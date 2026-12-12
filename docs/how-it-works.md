# How the FiatTokenProxy works

This walks through `contracts/FiatTokenProxy.flattened.sol` — the Centre/Crypto.com
proxy that fronts USDC-style tokens — and lines it up with what the dashboard reads.

The file is one contract spread over four inheritance layers, all compiled with
`pragma solidity 0.6.12`:

```
Proxy                              delegatecall plumbing + fallback
└── UpgradeabilityProxy            + implementation pointer (legacy zOS slot)
    └── AdminUpgradeabilityProxy   + admin pointer, ifAdmin, upgradeTo*, changeAdmin
        └── FiatTokenProxy         + constructor that just forwards to the base
```

`FiatTokenProxy` itself adds nothing but a constructor. Everything interesting
happens in the three bases.

---

## 1. What gets deployed

You deploy `new FiatTokenProxy(implementationAddress)`. The constructor chain runs
bottom-up through the bases:

| Step | Code | Effect |
| --- | --- | --- |
| 1 | `UpgradeabilityProxy` constructor | `assert(IMPLEMENTATION_SLOT == keccak256("org.zeppelinos.proxy.implementation"))`, then `_setImplementation(impl)` |
| 2 | `AdminUpgradeabilityProxy` constructor | `assert(ADMIN_SLOT == keccak256("org.zeppelinos.proxy.admin"))`, then `_setAdmin(msg.sender)` |
| 3 | `FiatTokenProxy` constructor | empty |

Two consequences worth internalising:

* **The deployer becomes the admin.** There is no `initialize(admin)` call and no
  two-step transfer. Whoever sends the deploy transaction controls upgrades.
* **The implementation address must already be a contract**, because
  `_setImplementation` calls `Address.isContract()` and reverts on EOAs. So the
  implementation is always deployed first.

The `assert` statements are compile-time-ish sanity checks over a constant: if the
hash ever stopped matching the hardcoded constant, deployment would fail. They cost
gas once and prove nothing at runtime.

---

## 2. The two storage slots

A proxy must reserve storage that the implementation can never touch. This
contract predates EIP-1967, so it uses the original zeppelinOS scheme: hash a
label, use the hash as the slot. The odds of an implementation's sequential
storage layout reaching slot `0x7050c9e0…3f8c3` are nil.

| Pointer | Slot | Value |
| --- | --- | --- |
| implementation | `0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3` = `keccak256("org.zeppelinos.proxy.implementation")` | address of the logic contract |
| admin | `0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b` = `keccak256("org.zeppelinos.proxy.admin")` | address that may upgrade |

Both are read and written with `sload`/`sstore` inside `assembly`, and both are
`private constant`, so they are inlined at compile time and take no storage slots
of their own.

**This is the part most tools get wrong.** EIP-1967 standardised *different* slots
(`0x360894a1…2bbc` for the implementation, `0xb5312768…6103` for the admin) and the
whole modern toolchain — OpenZeppelin's upgrades plugin, most explorers' "read as
proxy" tab, most forks of this contract — looks only there. On a genuine
FiatTokenProxy those slots are empty. A dashboard that reads only EIP-1967 shows
"not a proxy" and then confidently shows you the *proxy's* (nonexistent) ERC-20
state.

The dashboard reads all five slots: the two legacy ones, the two EIP-1967 ones, and
the EIP-1967 beacon slot.

---

## 3. Call routing: `ifAdmin` and the fallback

The proxy has exactly five functions of its own:

| Function | Selector | Guarded? |
| --- | --- | --- |
| `admin()` | `0xf851a440` | no |
| `implementation()` | `0x5c60da1b` | no |
| `changeAdmin(address)` | `0x8f283970` | `ifAdmin` |
| `upgradeTo(address)` | `0x3659cfe6` | `ifAdmin` |
| `upgradeToAndCall(address,bytes)` | `0x4f1ef286` | `ifAdmin` |

Everything else falls into `fallback() external payable`, which runs:

```
_fallback()
├── _willFallback()        // reverts if msg.sender == admin
│   └── super._willFallback()   // Proxy: no-op
└── _delegate(_implementation())
    └── delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
        ├── success -> return(0, returndatasize())
        └── failure -> revert(0, returndatasize())
```

Three details in that flow:

1. **`_willFallback` blocks the admin from using the token.** If the admin calls
   `transfer(...)`, it reverts with "Cannot call fallback function from the proxy
   admin". The intent is to stop an operator from fat-fingering token movements
   through the proxy address. It does not limit upgrade power in any way.
2. **The delegatecall forwards all gas and copies the whole return payload.** No
   gas cap, no return-size cap. Fine when the target is trusted (it is — it's your
   own code), but it means a malicious implementation can grief the caller with
   memory expansion.
3. **`msg.sender`, `msg.value`, `address(this)` and storage all stay with the
   proxy.** The implementation only supplies *code*. This is why a token balance
   lives at the proxy address, and why the proxy's own pointers had to live in
   hashed slots.

There is no `receive()` function. Ether sent to the proxy is accepted by the
payable fallback and then… stays there (§6).

---

## 4. What an upgrade actually does

`upgradeTo(newImpl)`:

```
require(msg.sender == admin)      // ifAdmin
require(isContract(newImpl))      // _setImplementation
sstore(IMPLEMENTATION_SLOT, newImpl)
emit Upgraded(newImpl)
```

`upgradeToAndCall(newImpl, data)` does the same, then:

```
(bool success,) = address(this).call{value: msg.value}(data);
require(success);
```

That self-call is the subtle one. `address(this)` is the proxy, so:

* the call re-enters the proxy's fallback,
* `_willFallback` passes (`msg.sender` is the proxy, not the admin),
* the proxy delegatecalls the **new** implementation with your `data`,
* inside that call, `msg.sender == address(proxy)`.

So a function you call this way sees the proxy as its caller, and any initialiser
guard of the shape `require(msg.sender == admin)` will fail while
`require(!initialized)` will succeed for the admin. If the new implementation
leaves an initialiser that *anyone* can call, that initialiser is open to everyone
the moment the upgrade lands. This is the classic "uninitialised implementation /
unprotected initializer" risk, and `upgradeToAndCall` is exactly the tool that
creates the window.

`changeAdmin(newAdmin)` requires `newAdmin != address(0)` and otherwise accepts
anything — one step, no confirmation, no check that the new admin can actually
send transactions.

---

## 5. Walking a single `transfer` end to end

Say a holder calls `transfer(bob, 100e6)` on the proxy address:

1. No proxy function matches selector `0xa9059cbb`, so `fallback()` runs.
2. `msg.sender` is not the admin, so `_willFallback` passes.
3. `_delegate(impl)` copies the calldata and `delegatecall`s the implementation.
4. The implementation's `transfer` executes with `address(this)` = proxy, so
   `balanceOf[proxy]` in the token's storage is what changes.
5. Return data is copied back verbatim; a revert is bubbled with its original
   revert data (the assembly `revert(0, returndatasize())` preserves the reason).
6. The caller sees a normal ERC-20 `transfer` that returned `true`.

Nothing in the proxy writes to the token's storage layout — the proxy's own state
is four hashed slots away from anything the implementation could allocate.

---

## 6. Things the contract deliberately does *not* have

Worth listing, because each absence is a design decision with a consequence:

| Missing | Consequence |
| --- | --- |
| Timelock on upgrades | An upgrade takes effect in the same block the admin signs it. |
| Two-step admin transfer | A typo in `changeAdmin` can lock upgrades forever. |
| EIP-1967 slots | Standard tooling cannot see the pointers. |
| Beacon pattern | Implementation is per-proxy, not shared. |
| `receive()` / ETH sweep | ETH sent to the proxy is permanently stuck. |
| Initialisation of the implementation | The implementation must guard its own `initialize()`. |
| Events beyond `Upgraded` / `AdminChanged` | No on-chain record of *why* an upgrade happened. |
| Any pause / blacklist logic | All of that lives in the implementation, not the proxy. |

---

## 7. How the dashboard maps onto all of this

| Dashboard field | Chain call |
| --- | --- |
| Proxy identity / standard | `eth_getStorageAt` on the two legacy slots + three EIP-1967 slots |
| `admin()` vs slot | `eth_call` selector `0xf851a440` compared against the raw slot word |
| `implementation()` vs slot | `eth_call` selector `0x5c60da1b` compared against the raw slot word |
| Proxy code size / hash | `eth_getCode(proxy)` |
| Admin type (EOA vs contract) | `eth_getCode(admin)` — 0 bytes means a single key |
| Implementation size / hash | `eth_getCode(impl)` and `keccak256` of it |
| Token state | `eth_call` through the proxy: `name()` `0x06fdde03`, `symbol()` `0x95d89b41`, `decimals()` `0x313ce567`, `totalSupply()` `0x18160ddd`, `paused()` `0x5c975abb`, … |
| Upgrade history | `eth_getLogs` on `Upgraded(address)` = `0xbc7cd75a…5c2d3b` and `AdminChanged(address,address)` = `0x7e644d79…c9798f` |

All of it is read-only. The dashboard never has a reason to hold a key.

---

## 8. Which getters actually exist

Every getter this dashboard calls was checked against Circle's own contracts
(`circlefin/stablecoin-evm`), not just the flattened file — see
`contracts/abi/upstream-surface.json` and `test/abi-surface.check.mjs`.

Two details that are easy to get wrong:

* **`version()` returns `"2"`** on `FiatTokenV2_1` and later. It exists for the EIP-712
  domain separator, not for semantic versioning.
* **`mintingFinished()` is legacy.** The original V1 had a `finalize()` path that set it;
  modern implementations no longer expose it, so on a current deployment the call
  reverts and the dashboard reports it as unavailable. That is correctness, not a bug —
  and it is why the field is never used to decide whether a token is "finished".

## 9. Reading from the browser instead of the Worker

The deployed Worker makes every RPC call from its own egress. In a sandboxed preview
that egress can be blocked, and then no read can be proven at all. Browser-direct mode
moves only the *transport*, never the logic: `public/lib/*` is a byte-identical copy of
`src/lib/*` (checked by `test/web-libs.check.mjs`), so the same `scanProxy` produces the
same `Scan` object whether it ran in the Worker or in the tab.

The Worker's contribution shrinks to `GET /api/endpoints?chain=…` — routing data, not
reads. Consequence for the security model: `connect-src` can no longer be `'self'`, so it
names an explicit public-RPC allowlist and `test/security.check.mjs` asserts it stays a
list of known hosts rather than a blanket `https:`.
