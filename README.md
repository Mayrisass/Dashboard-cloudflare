# FiatToken Proxy Monitor

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Mayrisass/Dashboard-cloudflare)

A read-only Cloudflare Worker dashboard for **Centre / Crypto.com `FiatTokenProxy`**
contracts — the upgradeable proxy that fronts USDC-style tokens.

It exists because of two facts about that proxy:

1. **It keeps its pointers in legacy zOS slots**, not the EIP-1967 slots that
   OpenZeppelin's plugin, most explorers' "read as proxy" tab, and most security bots
   look at. On a genuine `FiatTokenProxy` those standard slots are **empty**, so
   generic tooling reports "not a proxy" and then shows you the wrong thing.
2. **Its admin can replace the implementation with no timelock and no on-chain
   limit** — meaning upgrade authority is the whole trust model, and it is worth
   seeing it clearly.

So the dashboard reads *everything* and then reports where the chain agrees with
itself, and where it doesn't.

```
Proxy identity · Upgrade authority · Implementation · Token state
Token roles · Storage slots (both families) · Upgrade history · Security signals
```

---

## Quick start

```bash
# 1. Look at it now, no network needed (synthetic fixtures, clearly labelled)
npm install
npm run dev:demo        # http://localhost:8787

# 2. Run it against real chains
npm run dev             # needs outbound access to a public RPC

# 3. Deploy
npx wrangler deploy     # Worker + ./public as static assets
```

### One file, no server

`demo/dashboard.html` is the whole dashboard in a single file — stylesheet, scan code and
an in-page stand-in for the Worker inlined, running `DEMO=1` fixtures. Double-click it; no
install, no server, no network, no hostname. It is generated, not hand-written:

```bash
npm run build:standalone   # rebuild after touching public/app.js or src/lib/*
```

`test/standalone.check.mjs` fails if the committed file is stale, if any `<script src>` or
`<link rel="stylesheet">` survives (a dangling reference is invisible when a page is opened
from disk), and if the file does not render a scan in jsdom with scripts enabled — including
with `localStorage` throwing, which is what a sandboxed iframe does.

`DEMO=1` (or `?demo=1` on the API, or `DEMO="1"` in `wrangler.toml`) swaps the RPC for
fixtures that answer through the *same* decoding path. Demo mode has three scenarios —
`standard` (multisig admin), `eoa` (single-key admin), `mixed` (both slot families
populated) — so you can watch the findings engine change its verdict.

## Deploy from the dashboard

The Worker needs your Cloudflare account, so this part is yours to click. No terminal, no
token to create — Cloudflare's build service reads `wrangler.toml` itself.

**One click.** <https://deploy.workers.cloudflare.com/?url=https://github.com/Mayrisass/Dashboard-cloudflare>
— authorise GitHub and Cloudflare, accept the defaults, deploy. This clones the repository
into your own account and wires up Workers Builds, so later pushes redeploy themselves. It
needs a **public** repository, which this one is.

**Or the plain dashboard flow**, which also works if you ever make the repo private again:

1. <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Workers** →
   **Import a repository** (the "Connect to Git" flow).
2. Authorise the **Cloudflare Workers GitHub App** for the `Dashboard-cloudflare`
   repository (a private repo needs this explicit grant; a public one does not).
3. Pick branch `main`. Build command: leave blank. Deploy command: `npx wrangler deploy`
   (Cloudflare pre-fills it from `package.json`).
4. **Deploy**. First build takes ~30–60 s, then you get
   `fiat-token-proxy-monitor.<your-subdomain>.workers.dev`.

That URL is permanent, has real network access, and is where browser-direct mode and
Cloudflare Access (§7c in `docs/operations.md`) actually mean something. Every later push
to `main` redeploys automatically.

Optional, once deployed: `GET /api/health` should return `"ok": true`; put the hostname in
`wrangler.toml`'s `[vars]` later only if you need `DEMO`, `RPC_*`, `ACCESS_*` or
`DIRECT_ENDPOINTS`.

### Prove it before you deploy

The local dev server is Node; the deployed Worker is `workerd`. Both can be checked offline:

```bash
npm run preview      # wrangler dev --local: the real runtime, real asset binding
npm test             # 13 suites, including the single-file, docs, secrets and UI renders
```

`npm run preview` serves the same page from the same `public/` directory through the same
`src/worker.js` you are about to ship, so anything that renders there renders in production.

## Verify against real chains

Fixtures prove the decoding logic; only a live run proves it against real bytes.

```bash
node scripts/live-verify.mjs        # 6 known proxies → one report
node scripts/live-verify.mjs --only=ethereum
node scripts/live-verify.mjs --chain=ethereum --address=0x… --rpc=https://your-node
node scripts/live-verify.mjs --mock # self-test, no network
```

Per target it asserts: proxy has code · legacy zOS pointers in use (not EIP-1967) ·
implementation slot == getter · admin slot == getter · implementation is a contract ·
admin is a contract (not an EOA) · `decimals == 6` · symbol present. It also groups the
scanned proxies by runtime bytecode hash (bridge deployments of one build should hash
identically), writes `live-verify-report.json`, prints a paste-ready summary, and exits
non-zero on any failure — so it drops into CI unchanged.

RPC endpoints are overridable per chain: `RPC_ETHEREUM`, `RPC_POLYGON`, `RPC_ARBITRUM`,
`RPC_OPTIMISM`, `RPC_BASE`, `RPC_AVALANCHE` (or `RPC_URL` for all).

### No terminal? Read the chain in your browser

Tick **Read chain in my browser** in the dashboard. The page then asks
`GET /api/endpoints?chain=…` for a public endpoint list and runs the *same* scan code
locally, so the read happens from your machine and never touches the Worker's egress.
The blue banner names the endpoint that answered, the badge switches to
`browser-direct`, and if every endpoint fails the error lists each host with its reason.

`RPC_<CHAIN>` / `RPC_URL` overrides are **never** returned by `/api/endpoints`, because
those normally hold an API-keyed provider URL and this response is served to a browser —
publishing it would leak the key and bill the visitor's scans to your account. To add an
extra public host, use `DIRECT_ENDPOINTS=https://my-node.example/rpc` (comma-separated,
https only, credentials in the URL are dropped) and add the same host to `connect-src`.

The preference is remembered in `localStorage['ftpm:direct']`. `connect-src` in
`src/lib/security.js` *and* `public/_headers` must keep listing the same hosts; the
browser imports `public/lib/*`, generated from `src/lib/*` by `npm run sync:web`
(runs automatically on `npm run dev`). `test/web-libs.check.mjs` fails on drift.

---

## API

| Endpoint | Returns |
| --- | --- |
| `GET /api/health` | liveness, demo state, chain keys, `access: enforced \| off` |
| `GET /api/whoami` | the Access-verified email and whether a policy is enforced |
| `GET /api/chains` | chains, chain ids, explorers, preset addresses |
| `GET /api/scan` | full inspection — see below |
| `GET /api/endpoints` | public RPC hosts for browser-direct mode (`?chain=`) |
| `GET /api/monitor/state` | watchlist, stored snapshots, which state backend is live |
| `POST /api/monitor/run` | run the monitor now (`x-monitor-token`), `?dry=1` skips the webhook |

Responses carry `x-ratelimit-limit` / `-remaining` / `-reset`; over the limit they are
`429` with `Retry-After`.

```bash
curl "https://<worker>/api/scan?chain=ethereum&address=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
```

Query params: `chain` (default `ethereum`), `address` (**required**), `watch`
(optional holder/minter lookup), `lookback` (blocks, 1 000–2 000 000), `scenario`
(demo only). Live responses are cached at the edge for 30 s.

A scan reports:

* `contract` — proxy code size + `keccak256` of the runtime bytecode;
* `proxy.standard` — `zos-legacy` | `eip1967` | `mixed` | `none`, with raw words for
  both slot families plus the beacon slot;
* `proxy.getters` vs the slots, and whether they agree;
* `implementation` and `admin` — address, code size, code hash, and for the admin,
  `kind: "contract" | "eoa" | "none"`;
* `token` — `name`/`symbol`/`decimals`/`totalSupply`/`paused`/`currency`/`version`,
  read **through** the proxy via delegatecall;
* `roles` — `owner`, `masterMinter`, `pauser`, `blacklister`;
* `events` — `Upgraded(address)` and `AdminChanged(address,address)` in the window;
* `findings` — severity-ranked observations with an explanation and a next step.

---

## What the findings mean

The engine flags, among others:

| Signal | Severity | Meaning |
| --- | --- | --- |
| `implementation()` ≠ storage slot | critical | something is lying; only one pointer receives the delegatecall |
| both legacy **and** EIP-1967 slots populated | critical | two owners, a migrated proxy, or an impostor built to satisfy every tool |
| admin is an EOA | high | one private key can rewrite every balance |
| no admin / no implementation / implementation has no code | critical | uninitialised or bricked proxy |
| legacy zOS slots in use | info | expected for this contract; explains why standard tooling misreads it |
| `upgradeToAndCall` present | info | the admin can upgrade and initialise atomically — check for unprotected initialisers afterwards |
| token paused | high | transfers are being blocked |

A clean scan means *"the chain agrees with itself"*. It does **not** mean *"safe"* —
see the review.

---

## Monitoring

The dashboard shows state when you look; the **cron monitor** compares state across
looks and tells you what moved. `src/lib/monitor.js` runs from the Worker's
`scheduled()` handler and stores one snapshot per target in KV.

It alerts on changes to the four things that matter — implementation address,
implementation bytecode, admin, and the proxy's own bytecode (an immutable proxy should
never change) — plus pause flips, new critical/high findings, and scan failures.
Alerts are diffed against stored state, so a persistent outage fires once instead of
every five minutes, and the first observation is a silent baseline *unless* it is
already failing.

```bash
npx wrangler kv namespace create STATE     # then uncomment [[kv_namespaces]]
npx wrangler secret put SLACK_WEBHOOK     # Slack or Discord webhook
npx wrangler secret put MONITOR_TOKEN     # enables POST /api/monitor/run
# WATCHLIST = "ethereum:0x…,polygon:0x…"   in [vars]; crons = ["*/5 * * * *"]
```

Without the KV binding everything still runs but reports `stateBackend: "memory"` —
snapshots die with the isolate, which is exactly the failure the field exists to
expose. Full setup and the alert table: [`docs/operations.md`](docs/operations.md).

## Pinning

The Implementation card can pin the current bytecode hash in `localStorage` — a
per-browser convenience; the cron monitor above is the durable version. The next
scan that returns a different hash renders a red **hash CHANGED since pin** badge. It is
a five-second intrusion-detection system for the only event that really matters on this
contract.

---

## Project layout

```
src/worker.js              Cloudflare Worker entry (API + static assets)
src/lib/api.js             HTTP routes shared by Worker and dev server
src/lib/chains.js          chain presets and RPC defaults
src/lib/fiat-token.js      the scan: slots, getters, token state, logs, findings
src/lib/rpc.js             JSON-RPC batching, timeouts, endpoint fallbacks
src/lib/keccak.js          dependency-free keccak256 → selectors, topics, slots
src/lib/abi.js             minimal ABI encode/decode
src/lib/monitor.js         watchlist, snapshot diffing, alerts, webhook
src/lib/security.js        CSP + security headers (mirrored in public/_headers)
src/lib/ratelimit.js       per-client fixed-window limiter for the RPC fan-out
src/lib/mock-rpc.js        demo fixtures (a stub RPC, not a chain simulator)
public/                    dashboard: index.html, app.js, styles.css (no build step)
scripts/dev-server.mjs     local server using the same handler as the Worker
test/                      keccak vectors, scan pipeline, jsdom UI render
contracts/                 the flattened proxy source under inspection
docs/                      how-it-works.md · security-review.md · operations.md
```

There is **no build step and no runtime dependency**: the browser runs a plain ES
module, the Worker imports plain ES modules, and `wrangler`/`jsdom` are dev-only.

## Tests

```bash
npm test
```

* `test/keccak.check.mjs` — known vectors (including the two slot constants the
  contract itself `assert`s), rate-boundary lengths, and 400 fuzz inputs cross-checked
  against the retained BigInt reference implementation.
* `test/scan.check.mjs` — full scan against the stub RPC in all three scenarios,
  plus an empty-address case.
* `test/api.check.mjs` — routing, validation, the demo toggle, the live
  edge-cache path (store then hit, with no second RPC call) and the 502 error shape.
* `test/abi-surface.check.mjs` — every probed getter checked against the vendored
  upstream surface (existence, return type, read-only), plus slot-constant parity.
* `test/security.check.mjs` — CSP/`_headers` parity, policy-vs-source compatibility
  (no inline scripts, handlers or eval), the rate limiter's window maths and its
  degrade-open behaviour.
* `test/ui.check.mjs` — renders `public/app.js` against the real API handler in jsdom
  and asserts the cards, tables, timeline, pin flow, error path — and that a hostile
  token name renders as text rather than markup.

CI runs the lot on every push, then does a `wrangler deploy --dry-run` so a broken
import or config cannot reach `main` and fail at deploy time.

---

## Provenance: are the getters real?

The scanner calls `name()`, `currency()`, `version()`, `blacklister()`… on whatever
implementation sits behind the proxy. Those were originally assumptions read off the
flattened source, which is a bad basis for a tool that reports "n/a" as a fact.

`contracts/abi/upstream-surface.json` is a vendored snapshot of Circle's own contracts
(`circlefin/stablecoin-evm`), recording every public state variable and external function
of the `FiatTokenV2_2` inheritance chain, the proxy's five functions, and its two storage
slot constants — with the upstream commit as provenance. `test/abi-surface.check.mjs`
asserts every probe exists, returns the type we decode, and is read-only; that the proxy
exposes the five admin functions; and that the upstream slots are byte-identical to the
ones this repo derives with its own keccak.

It also settled two things worth knowing:

- **`mintingFinished()` is legacy.** Present on the original V1 deployments, absent from
  modern implementations. It is still probed, but marked `legacy` — a revert there is
  expected, not a fault.
- **`version()` returns `"2"`,** not a `"2.2"`-style string, on V2_1 and later.

Refresh it deliberately against a local clone:

```bash
git clone --depth 1 https://github.com/circlefin/stablecoin-evm /tmp/stablecoin-evm
npm run surface:refresh -- --repo=/tmp/stablecoin-evm
```

### Requiring a sign-in

No accounts are built in — the dashboard only reads public chain state. To restrict who
can open it, put **Cloudflare Access** (Zero Trust, free ≤ 50 users, email one-time code)
in front of the hostname and set `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` on the Worker; it
then verifies the Access JWT on every `/api` call and answers `401` otherwise. Off when
unset. Step-by-step, no terminal: `docs/operations.md` §7c. `test/access.check.mjs` mints
real RS256 tokens and asserts the refusals — expired, forged, wrong audience, wrong team,
`alg=none`, tampered payload, rotated `kid`, unreachable cert endpoint.

## Security posture

The dashboard renders strings it did not author — `name`, `symbol`, `version` come from
whatever contract you point it at, and everything else comes from an RPC you may not
control. So:

- **CSP** — `default-src 'none'; script-src 'self'; …`, served from `public/_headers`
  for static assets and from the Worker for `/api/*`. `script-src` has no
  `unsafe-inline` and no `unsafe-eval`; there is no inline script, no inline event
  handler and no third-party origin in the page.
- **Escaping** — every chain-controlled string passes through `esc()` before it reaches
  markup. Proven behaviourally: a fixture returns `<img src=x onerror=alert(1)>` as the
  token name and the test asserts the DOM contains no `<img>`, no injected `<script>`,
  and the payload as *text*.
- **Header parity** — `public/_headers` and `src/lib/security.js` must stay identical;
  a test fails the build if they drift.
- **Rate limiting** — `/api/scan` fans out to a public RPC, so it is gated per client IP
  (`RATE_LIMIT_SCAN`, default 30/min) with `429` + `Retry-After` and `x-ratelimit-*`
  headers. Counters live in KV when bound, memory otherwise; a broken counter degrades
  **open**, because refusing legitimate traffic is worse than one uncounted request.
- **Deliberately absent** — `frame-ancestors` / `X-Frame-Options`. They are the right
  default for a public deployment but would block embedding, including preview panes.
  One line in `public/_headers` when you want them; see
  [`docs/operations.md`](docs/operations.md).

## Performance and the Cloudflare plan

A scan hashes three runtime bytecodes (proxy, implementation, admin), so keccak is the
CPU hot path. The first implementation used BigInt lanes and cost ~14.8 ms per scan —
over Cloudflare's entire **10 ms free-plan CPU budget**, i.e. `Error 1102` on deploy.

It now uses 32-bit lane halves with a precomputed rho/pi walk:

| Code | Bytes | Before | After |
| --- | --- | --- | --- |
| proxy | 2,518 | 1.86 ms | 0.15 ms |
| admin contract | 1,842 | 1.36 ms | 0.10 ms |
| implementation | 14,722 | 11.59 ms | 0.78 ms |
| **per scan (3 hashes)** | | **14.81 ms** | **1.03 ms** |

Roughly 30× on raw hashing, 14× end-to-end. That leaves ~9 ms of the free-plan budget
for JSON, ABI decoding and everything else, so **Workers Free is enough** — no Paid plan
needed to run this. Re-measure on your hardware with:

```bash
npm run bench:keccak
```

The rewrite is not trusted on vibes: `keccak.check.mjs` cross-checks 400 pseudo-random
inputs and every rate boundary (135/136/137, 271/272/273 B) against the original BigInt
implementation, retained at `test/reference/keccak-bigint.mjs`, plus the known vectors
including the contract's own asserted slots.

## Read the docs

* [`docs/how-it-works.md`](docs/how-it-works.md) — constructor chain, both slot
  families, `ifAdmin`, the fallback/delegatecall path, `upgradeToAndCall`'s self-call,
  and how each dashboard field maps to a specific `eth_*` call.
* [`docs/security-review.md`](docs/security-review.md) — nine findings with severity,
  exploit paths and mitigations; trust model; what the review does not cover;
  a verification checklist.
* [`docs/operations.md`](docs/operations.md) — due diligence flow, incident triage,
  change detection, alert rules, a Cron Trigger recipe, an upgrade runbook, and the
  honest limitations.

---

## Scope and disclaimers

Read-only by construction: `eth_getStorageAt`, `eth_call`, `eth_getCode`,
`eth_getLogs`. No wallet, no signing, no keys.

The dashboard is only as truthful as its RPC endpoint — a hostile provider can show you
a clean scan of a hostile contract. For anything load-bearing, point it at a node you
control and cross-check a second source. Preset addresses are conveniences, not
assertions: whatever the chain returns is what gets rendered.

Not affiliated with Circle, Centre, Coinbase or Crypto.com. The proxy source in
`contracts/` is their code, included for reference under its own MIT-style notices;
everything else here is MIT.
