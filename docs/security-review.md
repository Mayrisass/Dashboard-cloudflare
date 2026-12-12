# Security review: FiatTokenProxy

**Subject:** `contracts/FiatTokenProxy.flattened.sol` — `Proxy` → `UpgradeabilityProxy`
→ `AdminUpgradeabilityProxy` → `FiatTokenProxy`, Solidity 0.6.12.
**Nature of review:** static read of the source, plus live behaviour reproduced against
the dashboard's demo fixtures. Not a formal audit, no fuzzing, no symbolic execution,
no access to the deployment keys.
**Scope:** the proxy only. The token implementation that the proxy delegates to
(`FiatTokenV1`/`V2.x`) is **out of scope** and carries its own, much larger attack
surface (mint, blacklist, pause, permit, transfer hooks).

---

## Summary

The proxy is a well-known, minimal, battle-tested pattern: hash-slot storage plus a
delegating fallback. Its *code* has no memory-safety or access-control bug that I can
find. Its risk is concentrated in one place — **upgrade authority is unbounded and
un-delayed** — and in one *interoperability* trap: **it uses pre-EIP-1967 slots**, so
most tooling misreads it.

| # | Finding | Severity | Affected party |
| --- | --- | --- | --- |
| 1 | Admin can replace the implementation with no timelock or on-chain limit | **Critical (by design)** | Everyone holding the token |
| 2 | `upgradeToAndCall` opens an initialiser window; `require(success)` discards the reason | **High** | Token integrity after upgrades |
| 3 | Legacy zOS slots defeat EIP-1967 tooling, enabling "verification" of the wrong contract | **High** | Integrators, users, auditors |
| 4 | Admin is a single address with one-step `changeAdmin`; a typo permanently freezes upgrades | **Medium** | Issuer/operators |
| 5 | Ether sent to the proxy is unrecoverable (payable fallback, no sweep) | **Medium** | Anyone who sends ETH |
| 6 | Selector shadowing makes 3 admin functions behave differently per caller | **Medium** | Integrators, future implementations |
| 7 | Unbounded gas + full returndata copy in `_delegate` | **Low** | Callers, if implementation is hostile |
| 8 | The admin cannot operate the token through the proxy (deliberate) | **Low / informational** | Operators |
| 9 | Solidity 0.6.12 is long EOL; source pinning is the only reproducibility guarantee | **Informational** | Builders |

---

## 1. Upgrade authority is absolute — Critical, by design

```solidity
function upgradeTo(address newImplementation) external ifAdmin {
    _upgradeTo(newImplementation);
}
```

Whoever sits in `ADMIN_SLOT` can point the proxy at *any* contract with *any*
storage-wrecking behaviour. The implementation's code is the token: with a hostile
implementation, the admin can:

* rewrite `balanceOf` for every address, then transfer everything out;
* mint without limit (`masterMinter` checks live in the implementation);
* set `paused = true` and freeze the entire supply;
* blacklist arbitrary addresses;
* write arbitrary values into any storage slot the layout exposes.

There is no cap, no delay, no veto, no on-chain review. The only thing standing
between the admin and the token's entire value is the multisig/threshold and key
hygiene of the issuer — off-chain, unauditable, and not verifiable from this source.

**What the proxy *does* enforce:** the new implementation must have code
(`Address.isContract`), so you cannot brick by pointing at an EOA, and you cannot
point at the zero address. That is a typo guard, not a safety mechanism.

**Mitigations (in order of value):**

1. Confirm the admin is a multisig with a publishable signer set and threshold — not
   an EOA. The dashboard shows `admin` type explicitly, and an EOA admin should be
   treated as an incident.
2. Ask for a timelock (e.g. 24–48h) between proposing and applying an upgrade. This
   contract has none; an admin that is a timelock contract gives you the same effect.
3. Monitor `Upgraded(address)` continuously and diff the new implementation's
   bytecode hash against a pinned value — the moment the pointer moves, you want to
   know before the next block's withdrawals.
4. Keep an independent record of the expected implementation per chain.

**Residual risk:** irreducibly high. This is how upgradeable tokens work; the
question is only whether you trust the operator.

---

## 2. `upgradeToAndCall` — the initialiser window — High

```solidity
function upgradeToAndCall(address newImplementation, bytes calldata data)
    external payable ifAdmin
{
    _upgradeTo(newImplementation);
    (bool success,) = address(this).call{value: msg.value}(data);
    require(success);
}
```

Four separate issues in five lines.

**(a) `msg.sender` inside the call is the proxy, not the admin.** The call is to
`address(this)`, so the delegated function runs with `msg.sender == proxy`. An
initialiser guarded by `require(msg.sender == adminAddress)` will *revert*;
an initialiser guarded by `require(msg.sender == address(this))` will pass. Either
way, the guard you wrote is not the guard you get. Anyone reasoning about "the admin
initialised it" needs to know this.

**(b) Any unguarded initialiser is open to the world.** Because the upgrade is
atomic with the initialise call, the exposure window is normally one transaction —
but if `data` initialises only *part* of the state, or the implementation exposes a
second initialiser (a `initializeV2()` pattern), it stays callable by anyone
afterwards. This is the single most common way an upgradeable token gets taken over.
After every upgrade: enumerate the new implementation's `initialize*` functions and
check each one's guard and `initialized` flag.

**(c) `require(success)` throws away the revert reason.** Debugging a failed
`upgradeToAndCall` gives you a bare revert. Not a security hole, but it turns a
5-minute diagnosis into an hour of guessing, and it hides *why* an initialiser
refused the call. If you control a fork, capture the returndata:
`if (!success) { assembly { revert(add(returndata,32), mload(returndata)) } }`.

**(d) `payable` + `call{value: msg.value}` strands ETH.** The value is sent from the
proxy to the proxy. The balance does not move, and there is no sweep function, so any
ETH attached to an upgrade is stuck forever (§5).

---

## 3. Legacy zOS slots defeat modern tooling — High (interoperability)

Implementation and admin live at:

```
0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3   implementation
0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b   admin
```

EIP-1967 (and therefore OpenZeppelin's upgrades plugin, most "read as proxy" tabs,
and most security bots) reads instead:

```
0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc   implementation
0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103   admin
```

On this contract the EIP-1967 slots are **empty**. The security consequence is not
theoretical: a checker that reads only EIP-1967 sees no implementation, falls back to
"this is not a proxy", and then reports the proxy's own storage (all zeroes) as the
token state — or, worse, a tool that guesses will show an address that receives no
delegatecalls. Someone "verifying" an address this way can sign off on a phishing
clone, or reject the genuine contract.

**Mitigations:**

* Read both families and compare, as the dashboard does. A genuine FiatTokenProxy has
  legacy slots set and EIP-1967 slots empty.
* Both families populated is not "belt and braces" — it's a red flag (two owners
  claiming the same proxy, or a purpose-built impostor that wants to look correct to
  every tool).
* Compare `keccak256(runtimeBytecode)` of the proxy against a known deployment. Bridge
  deployments of the same build share a bytecode hash; that hash is much harder to
  fake than a slot layout.

---

## 4. One-step admin transfer, and no proof the admin works — Medium

```solidity
function changeAdmin(address newAdmin) external ifAdmin {
    require(newAdmin != address(0), "...");
    emit AdminChanged(_admin(), newAdmin);
    _setAdmin(newAdmin);
}
```

An address with a typo — or a contract that cannot originate transactions, or a
multisig whose signers are lost — becomes the permanent admin. There is no
accept-transfer step, so nothing proves the new admin can act. If the new admin is
unusable, upgrades stop forever and the token is frozen at whatever implementation
it had. This is recoverable only by a *transaction from the new admin*, which by
assumption cannot happen.

**Mitigations:** whitelist-and-verify before calling; transfer to a contract you
control and test with a dry run on a fork; require two independent reviewers for any
`changeAdmin`. Monitor `AdminChanged` as a top-severity alert.

---

## 5. Ether is unrecoverable — Medium

`fallback() external payable` accepts ETH. There is no `receive()`, no `withdraw`, no
`sweep`, and `_willFallback` blocks the admin from using the fallback at all. Any ETH
sent to the proxy address — a fat-fingered transfer, a wallet that treats it as a
normal account, the `msg.value` from `upgradeToAndCall` — is stuck permanently.

The delegated token *could* move it (its code runs with the proxy's balance), but no
FiatToken implementation exposes a function that sends arbitrary ETH, and adding one
would be a far worse problem.

**Mitigation:** alert on `eth_getBalance(proxy) > 0`. Treat it as a mistake to be
fixed off-chain (a goodwill reimbursement), never as recoverable funds.

**Recovery nuance:** tokens (not ETH) sent *to the proxy address* are also stuck for
the admin, because the admin is barred from the fallback. The workaround is to
`changeAdmin(freshAddress)` and then transact from `freshAddress` — which means giving
up the admin role. Worth knowing before an incident, not during one.

---

## 6. Selector shadowing makes behaviour caller-dependent — Medium

The proxy answers five selectors itself. Two of them (`admin()`, `implementation()`)
are unguarded, so they are answered by the proxy for *every* caller, forever. Three
(`changeAdmin`, `upgradeTo`, `upgradeToAndCall`) are `ifAdmin`:

| Caller | `upgradeTo(x)` resolves to |
| --- | --- |
| the admin | the proxy's `upgradeTo` → upgrades the proxy |
| anyone else | `_fallback()` → `delegatecall` → **the implementation's** `upgradeTo`, if it has one |

So one selector can mean two different functions depending on `msg.sender`. Today's
FiatToken implementations don't define these selectors, so this is latent rather than
live. It becomes real the moment a future implementation adds a function whose
selector collides, or when a wrapper/aggregator assumes "calling `upgradeTo` on a
proxy reverts for non-admins". Symmetrically, `admin()` and `implementation()` on the
proxy permanently shadow any same-named implementation function.

**Mitigation:** treat these five selectors as reserved in every implementation you
deploy behind this proxy. Add a test that asserts the implementation's selector set is
disjoint from `{0xf851a440, 0x5c60da1b, 0x8f283970, 0x3659cfe6, 0x4f1ef286}`.

---

## 7. `_delegate` forwards all gas and copies all returndata — Low

```solidity
let result := delegatecall(gas(), implementation, 0, calldatasize(), 0, 0)
returndatacopy(0, 0, returndatasize())
```

No gas cap, no returndata cap. If the implementation is trusted (it is, by
assumption) this is correct and cheap. If it is not — the scenario in §1 — the attacker
already owns the token, so gas griefing is the least of your problems. It matters for
*integrators*: a proxy call can consume all forwarded gas and return an unbounded
payload, so aggregators should cap gas and treat returndata as hostile.

---

## 8. The admin is locked out of the token — Low / informational

`_willFallback()` reverts for the admin, so the admin cannot `transfer`, `approve`,
`balanceOf`… through the proxy address. This is a deliberate safety feature (it stops
an operator from signing token movements while doing admin work) and it is *not* an
access-control boundary — the admin doesn't need it, since they can replace the code.

---

## 9. Solidity 0.6.12 — informational

Every file is pinned to `0.6.12` (the `Address` library's `^0.6.2` is satisfied by it).
That is good for reproducibility of the deployed bytecode. 0.6.x is long past
end-of-life, so:

* do **not** recompile a fork with a "similar" compiler and assume bytecode parity —
  hash-pin the artifact instead;
* the compiler-version bugs that matter here (e.g. the 0.6.x `immutable`/`ABIEncoderV2`
  issues) don't apply to this file, which uses neither feature;
* immutability of the *deployed* code is a property of the chain, not the pragma.

---

## Trust model, stated plainly

| Assumption | If violated |
| --- | --- |
| The admin is controlled by an honest, high-threshold multisig | Full loss: balances, supply and blacklist state can be rewritten |
| The implementation currently at the pointer is the audited build | Full loss: hostile code executes with the token's storage and identity |
| Your RPC endpoint tells the truth | The *dashboard* (not the chain) lies to you |
| Integrators read the legacy slots | "Verified" wrong contracts, phishing clones accepted |

That third row deserves emphasis: this dashboard is only as honest as the RPC it
queries. For incident response, point `RPC_ETHEREUM` at a node you run, and cross-check
the implementation hash against a second source.

---

## What this review does **not** cover

* `FiatTokenV1`/`V2.x` implementation logic — mint/burn authority, blacklist semantics,
  `permit` (EIP-2612) replay, `transferWithAuthorization` (EIP-3009) domain handling,
  pause cascade. That's where most real incidents would originate.
* Storage-layout compatibility across upgrades. The proxy cannot detect a breaking
  layout change; only off-chain diffing can.
* Multisig configuration, signer key management, upgrade runbooks.
* Compiler/artifact reproducibility, or the deployed bytecode's match to this source.
  (Hashing `eth_getCode(implementation)` and comparing to a locally compiled artifact is
  the check to run; the dashboard exposes the hash for exactly that.)

---

## Checklist before trusting an address that claims to be this token

1. Legacy implementation slot is set; EIP-1967 implementation slot is empty.
2. `implementation()` equals the slot word; `admin()` equals the admin slot word.
3. Proxy runtime bytecode hash equals the hash of a known-good deployment on another
   chain (or the published artifact).
4. Admin is a contract, and that contract is the documented multisig/timelock.
5. Implementation bytecode hash is pinned and matches the last audited release.
6. `Upgraded`/`AdminChanged` history shows no unexplained change in the last N blocks.
7. Token answers `name()`/`symbol()`/`decimals()` **with the expected values** — a clone
   can copy these, so this only rules out breakage, not fraud.
