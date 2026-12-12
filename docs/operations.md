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

This is implemented — `src/lib/monitor.js` plus the Worker's `scheduled()` handler.

### Set it up

```bash
# 1. Durable state. Without this the monitor still runs, but snapshots die with
#    the isolate and it can never compare two runs.
npx wrangler kv namespace create STATE
#    → paste the id into wrangler.toml and uncomment [[kv_namespaces]]

# 2. Who to watch, and where to shout
npx wrangler secret put SLACK_WEBHOOK    # hooks.slack.com/… (Discord webhooks work too)
npx wrangler secret put MONITOR_TOKEN    # enables POST /api/monitor/run

# WATCHLIST goes in wrangler.toml [vars] or as a secret:
#   WATCHLIST = "ethereum:0x…,polygon:0x…,base:0x…"

# 3. Schedule it
#    [triggers]
#    crons = ["*/5 * * * *"]
npx wrangler deploy
```

Verify without waiting for a cron tick:

```bash
curl -X POST -H "x-monitor-token: $MONITOR_TOKEN" \
     "https://<worker>/api/monitor/run?dry=1"   # ?dry=1 skips the webhook
curl "https://<worker>/api/monitor/state"          # what it believes right now
```

### What it alerts on

| Code | Severity | Trigger |
| --- | --- | --- |
| `implementation-changed` | critical | implementation bytecode hash moved |
| `implementation-address-changed` | critical | pointer moved, bytecode identical |
| `admin-changed` | critical | admin slot changed |
| `proxy-code-changed` | critical | the proxy's *own* bytecode changed — an immutable proxy should never do this |
| `new-upgrade` | critical | a newer `Upgraded` event than last time |
| `admin-became-eoa` | high | admin slot now holds an address with no code |
| `paused` | high | token flipped to paused |
| `scan-failed` | high | target stopped answering (deduped: once per distinct error) |
| `new-finding` | critical/high | a new critical/high finding appeared |
| `unpaused`, `scan-recovered`, `info` | info | not sent to the webhook |

Alerts are **diffed against stored state**, not re-sent every run: a persistent
outage alerts once, a persistent pause does not spam, and the first observation is a
silent baseline — except when that first observation is already failing, which alerts
immediately so a typo'd address cannot masquerade as a healthy watch target.

The webhook payload is Slack-shaped (`{text}`) and switches to Discord's `{content}`
when the URL contains `discord`. Nothing is sent for info-only changes, and nothing at
all if no webhook is configured — the run still returns the alerts in its JSON.

### Scheduled-testing note

`wrangler dev` exposes the cron locally with `--test-scheduled`, then:

```bash
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
```

Remember `stateBackend: "memory"` means snapshots are per-isolate and the loop cannot
work; that field is in every response precisely so this failure is visible rather than
silent.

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
| `GET /api/health` | liveness, whether demo mode is on, available chains, `access: enforced \| off` |
| `GET /api/whoami` | the Access-verified email (or that the dashboard is open) |
| `GET /api/chains` | chain keys, chain ids, explorer URLs, known presets |
| `GET /api/endpoints?chain=` | public RPC hosts for browser-direct mode (never the `RPC_*` override) |
| `GET /api/scan?chain=&address=&watch=&lookback=&scenario=` | the full inspection |
| `GET /api/monitor/state`, `POST /api/monitor/run` | watchlist snapshots; on-demand monitor run |

`chain` is one of `ethereum`, `polygon`, `arbitrum`, `optimism`, `base`, `avalanche`
(or add your own in `src/lib/chains.js`). `watch` adds a holder/minter lookup.
`lookback` is in blocks (1,000–2,000,000; the API walks down a ladder if the RPC
refuses the range). `scenario` picks a fixture in demo mode. Responses are cached for
30s at the edge in live mode.

The response is documented by example: open the dashboard's *Raw scan payload* panel,
or `curl` the endpoint and read the JSON.

## 7b. Exposure: rate limits and framing

`/api/scan` is the expensive endpoint — one request becomes several RPC calls. Anyone
with the URL can spend your quota, so it is limited per client IP:

```bash
# in [vars] or as a secret
RATE_LIMIT_SCAN = "30"      # requests per minute per IP (default 30)
RATE_LIMIT_MONITOR = "10"   # POST /api/monitor/run per minute (default 10)
```

Over the limit you get `429` with `Retry-After`, and every response carries
`x-ratelimit-limit` / `-remaining` / `-reset`. Counters use the `STATE` KV namespace when
bound (approximate — KV is eventually consistent) and per-isolate memory otherwise. A
failing counter degrades **open** on purpose: a broken rate limiter should not take the
dashboard down.

Without `cf-connecting-ip` the limiter skips rather than bucketing every anonymous caller
together, since one shared bucket would let a single client lock everyone out. For hard
guarantees put Cloudflare's own Rate Limiting rules in front of the Worker.

### Browser-direct endpoints

`GET /api/endpoints` hands a browser the RPC hosts that direct mode will call from the
tab, so the rule is: **only public hosts may appear there**. `RPC_<CHAIN>` and `RPC_URL`
are excluded on purpose — they usually carry a provider API key, and a response served to
a browser publishes it. Extra public hosts go in `DIRECT_ENDPOINTS` (comma-separated,
`https` only, URLs with embedded credentials are dropped), and each one must also be added
to `connect-src` in `src/lib/security.js` **and** `public/_headers`. The test suite walks
every chain's `rpc` + fallbacks and fails if `connect-src` does not cover the host, because
a missing entry makes direct mode fail with a generic "could not reach" error rather than a
visible policy error.

### Framing

`public/_headers` deliberately omits `frame-ancestors` and `X-Frame-Options` so the page
can be embedded (preview panes, internal portals). If you deploy this publicly and nobody
needs to embed it, add:

```
/*
  Content-Security-Policy: … ; frame-ancestors 'none'
  X-Frame-Options: DENY
```

Bear in mind that `test/security.check.mjs` asserts the file matches
`src/lib/security.js` and that framing is *not* blocked, so update both the constant and
that assertion — the failure is the point: it stops a silent, unintended policy change.

## 7c. Requiring a sign-in (Cloudflare Access)

The dashboard has no accounts of its own: it only reads public chain state, so there is
no password to store and nothing to leak. If you still want only approved people to open
it, put **Cloudflare Access** in front. It is free for up to 50 users and signs people in
with a one-time code sent to their email — no passwords, nothing to reset.

### The click-by-click version (no terminal)

1. Deploy the Worker once (README §"Deploy from the dashboard"), so you have a hostname.
2. In the Cloudflare dashboard open **Zero Trust → Access → Applications → Add an
   application → Self-hosted**.
3. Application domain: the Worker hostname from step 1. Give it any name.
4. Add a policy: **Action = Allow**, **Include = Emails**, and list the addresses that
   may open the dashboard. Add a second rule **Action = Block**, **Include = Everyone**
   if you want to be explicit about everybody else.
5. Save. Copy the **Application Audience (AUD) Tag** from the application's *Overview*
   tab.
6. Worker → **Settings → Variables and Secrets**, add two **plain-text** variables:
   `ACCESS_TEAM_DOMAIN` = `your-team.cloudflareaccess.com` and `ACCESS_AUD` = the tag
   from step 5. (Neither is a secret; the AUD tag is public by design.)
7. Open the hostname in a private window. You get the Access sign-in page, and an email
   code lets you in. The dashboard then shows a small `signed in · you@example.com`
   chip next to the mode badge.

### Why the Worker checks again

Access runs **at the edge, before the Worker**. That covers the HTML but not every way a
Worker can be reached: the same code answers on `*.workers.dev`, on a custom domain, on a
service binding, or if the Access application is scoped to a path. So the Worker verifies
the `Cf-Access-Jwt-Assertion` header itself (`src/lib/access.js`):

* Off unless **both** variables are set — an unconfigured deployment behaves exactly as
  before, and `/api/health` reports `"access": "off"`.
* **RS256 only.** `alg: none` and `HS*` are refused before any key is fetched.
* `iss`, `aud`, `exp` and `nbf` are checked, with ±60 s of clock skew.
* The signing keys come from `https://<team>/cdn-cgi/access/certs`, cached for 10 minutes
  with a single in-flight request; a *failed* fetch is deliberately not cached.
* Unverifiable requests fail **closed** with `503` — if the keys cannot be read, the
  Worker cannot tell a real session from a forged one.
* `/api/whoami` returns the verified address, which is what the chip displays.

Static assets (`/`, `/app.js`, …) are served by Cloudflare's edge and never reach this
code, so **the Access application itself is what protects them** — the JWT check is
defence in depth for `/api/*`, not a replacement for the policy. `test/access.check.mjs`
generates real RS256 key pairs and asserts each refusal above, including the forged
signature, the swapped payload, the wrong audience and the rotated `kid`.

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
* **Getter drift.** The probes are checked against a vendored snapshot of Circle's
  contracts, not against the chain at runtime. If a future implementation drops a getter
  the dashboard shows `n/a`; that is visible, not silent, but refresh
  `contracts/abi/upstream-surface.json` when Circle changes the contracts.
* **The implementation is a black box here.** Token-level risks (mint authority,
  blacklist, EIP-3009 replay) are out of scope for a proxy inspector.
* **EOA detection is an inference.** `eth_getCode == 0x` means "no code *now*". A
  contract under construction, or one at a counterfactual address, looks the same. In
  practice, for an admin slot, no code means a key.
* **Rate limits.** Public endpoints throttle; the demo mode exists partly so the UI can
  be developed without hammering them. The dashboard's own limiter (§7b) protects your
  quota, not the upstream provider's.
