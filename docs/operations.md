# What you can do with this

The dashboard answers one question well: *"what does the chain say about this proxy's
upgrade authority and implementation, and does it agree with itself?"* Everything below
is a use of that single answer.

---

## 1. Due diligence on a token address

Before integrating a USDC-style token you were handed an address for:

1. Paste it in. Check **Proxy identity** says `legacy zOS slots`.
2. Check **Implementation**'s bytecode hash against the one you trust (pin it once,
   re-pin only after an audited release).
3. Check the **admin** is a contract — the published issuer multisig — not an EOA.
4. Check **Upgrade history** for changes you can't explain.
5. Cross-check the whole thing against a second chain or a second RPC.

The findings panel does steps 1–3 for you. Step 5 is on you; see §7.

## 2. Incident triage in the first five minutes

When "the token did something weird" hits a timeline:

```bash
curl -s "http://localhost:8787/api/scan?chain=ethereum&address=0x…" | jq '.scan | {
  admin: .admin.address, adminKind: .admin.kind,
  impl: .implementation.address, implHash: .implementation.codeHash,
  paused: .token.paused, supply: .token.totalSupplyFormatted,
  lastUpgrade: (.events.upgraded[0] // "none in window"), findings
}'
```

That tells you whether the pointer moved, whether the admin changed, whether the token
is paused, and whether anything structural looks tampered with. It will **not** tell you
why a balance changed — the proxy has no opinion about transfers.

## 3. Change detection between two scans

```bash
A=$(curl -s "…/api/scan?chain=ethereum&address=$TOKEN" | jq -S '.scan | {impl:.implementation.codeHash, admin:.admin.address, proxy:.contract.codeHash}')
sleep 300
B=$(curl -s "…/api/scan?chain=ethereum&address=$TOKEN" | jq -S '.scan | {impl:.implementation.codeHash, admin:.admin.address, proxy:.contract.codeHash}')
diff <(echo "$A") <(echo "$B") && echo "no structural change"
```

`diff` returning empty over a week of polling is the healthy state. Anything else means
one of three fields moved, and each has a distinct response (§5).

## 4. Alert rules worth wiring up

| Condition | Why | Action |
| --- | --- | --- |
| New `Upgraded(address)` log | the only high-impact event this contract can emit | page someone; diff the new code hash |
| New `AdminChanged(address,address)` log | control transfer, or a phishing hand-off | page someone; verify against the published multisig |
| `implementation.codeHash` ≠ pinned | implementation swapped without an event you saw | freeze integrations, investigate |
| `admin.kind == "eoa"` | a single key can rewrite the token | escalate; likely misconfiguration or impostor |
| `admin.address` ≠ published admin | wrong contract, or keys handed over quietly | escalate |
| `proxy.standard == "mixed"` | two owners claiming one proxy, or an impostor built to satisfy every tool | treat as hostile until proven otherwise |
| `paused == true` | transfers are failing for everyone | status page / support macro |
| `eth_getBalance(proxy) > 0` | ETH is stuck forever (§5 of the review) | fix off-chain, prevent recurrence |
| `implementation.codeSize == 0` | the proxy is bricked | escalate |

A Cloudflare Cron Trigger is the cheapest way to run this without a server:

```toml
# wrangler.toml
[triggers]
crons = ["*/5 * * * *"]
```

```js
// src/worker.js — add alongside the existing fetch handler
export default {
  async fetch(request, env, ctx) { /* ...as shipped... */ },

  async scheduled(_event, env, ctx) {
    const chains = (env.WATCHLIST ?? '').split(',').filter(Boolean);
    for (const entry of chains) {
      const [chain, address] = entry.split(':');
      const response = await handleApi(
        new URL(`https://x/api/scan?chain=${chain}&address=${address}`),
        env,
        {},
      );
      const { scan } = await response.json();
      const alerts = scan.findings.filter((f) => ['critical', 'high'].includes(f.severity));
      if (alerts.length) await notify(env.SLACK_WEBHOOK, { chain, address, alerts });
    }
  },
};
```

Set `WATCHLIST="ethereum:0x…,polygon:0x…"` and `wrangler secret put SLACK_WEBHOOK`.
Keeping the watchlist in a var (not in the page) also means your monitoring survives
someone clearing their browser.

## 5. Runbook: an unexpected `Upgraded` event

1. **Stop the bleeding:** if you integrate this token, halt deposits/withdrawals that
   depend on its behaviour.
2. **Snapshot:** `codeHash` of the new implementation, its address, the block and tx.
3. **Compare:** fetch the new implementation's bytecode from two independent RPCs;
   hashes must match. A mismatch between providers is itself an incident.
4. **Read the new code** if it's verified: look for changed `transfer`/`transferFrom`,
   new mint paths, new `initialize*` functions, changed blacklist logic.
5. **Check for unprotected initialisers** introduced by the upgrade (§2 of the review).
6. **Ask the issuer** for the announcement *and* the audit diff — an upgrade without a
   public explanation is the interesting case.
7. **Re-pin** the hash only after 1–6 clear.

## 6. As an integration gate

Wrap the scan in a check that runs in CI before you deploy a contract that talks to the
token:

```bash
ok=$(curl -s "…/api/scan?chain=$CHAIN&address=$TOKEN" | jq '
  .scan |
  (.proxy.standard == "zos-legacy") and
  (.proxy.signals.slotMatchesGetter and .proxy.signals.adminSlotMatchesGetter) and
  (.admin.kind == "contract") and
  (.implementation.isContract)')
[ "$ok" = "true" ] || { echo "token failed safety gate"; exit 1; }
```

This is a sanity gate, not a security proof — it catches the loud failures.

## 7. API reference

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | liveness, whether demo mode is on, available chains |
| `GET /api/chains` | chain keys, chain ids, explorer URLs, known presets |
| `GET /api/scan?chain=&address=&watch=&lookback=&scenario=` | the full inspection |

`chain` is one of `ethereum`, `polygon`, `arbitrum`, `optimism`, `base`, `avalanche`
(or add your own in `src/lib/chains.js`). `watch` adds a holder/minter lookup.
`lookback` is in blocks (1,000–2,000,000; the API walks down a ladder if the RPC
refuses the range). `scenario` picks a fixture in demo mode. Responses are cached for
30s at the edge in live mode.

The response is documented by example: open the dashboard's *Raw scan payload* panel,
or `curl` the endpoint and read the JSON.

## 8. Honest limitations

* **No storage proofs.** The dashboard trusts whichever RPC it is configured with. A
  malicious provider can show you a clean scan of a hostile contract. For anything that
  matters, run your own node (`RPC_ETHEREUM=…`) or compare two providers.
* **Logs are windowed.** Upgrade events come from `eth_getLogs` over a limited block
  range, and public providers cap ranges hard. An old upgrade may be outside the window — widen `lookback` or use an
  indexer. Absence of events in the window is not evidence of never upgraded.
* **Source is not verified.** The dashboard hashes bytecode; it does not prove the
  bytecode matches a published source file. Compile `contracts/FiatTokenProxy.flattened.sol`
  locally and compare hashes if you need that.
* **The implementation is a black box here.** Token-level risks (mint authority,
  blacklist, EIP-3009 replay) are out of scope for a proxy inspector.
* **EOA detection is an inference.** `eth_getCode == 0x` means "no code *now*". A
  contract under construction, or one at a counterfactual address, looks the same. In
  practice, for an admin slot, no code means a key.
* **Rate limits.** Public endpoints throttle; the demo mode exists partly so the UI can
  be developed without hammering them.
