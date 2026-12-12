/**
 * FiatToken Proxy Monitor — front-end.
 *
 * Plain ES module, no build step: the Worker serves it as a static asset.
 * All chain access goes through /api/scan on the same origin, so the browser
 * never needs to know (or be tricked about) which RPC endpoint is in play.
 */

const state = {
  chains: [],
  chain: null,
  scan: null,
  timer: null,
  loading: false,
  // Browser-direct mode: run the scan in this tab instead of asking the Worker.
  direct: false, // set from prefs below, once the shim exists
};

const $ = (selector) => document.querySelector(selector);

/**
 * localStorage is not always available: a sandboxed iframe, a private window or a
 * page opened as a local file can throw on access. Preferences are a convenience,
 * so a blocked store must degrade to "not remembered", never to a blank page.
 */
const prefs = (() => {
  try {
    const probe = 'ftpm:probe';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;
  }
})();

const readPref = (key) => {
  try {
    return prefs ? prefs.getItem(key) : null;
  } catch {
    return null;
  }
};

const writePref = (key, value) => {
  try {
    if (prefs) prefs.setItem(key, value);
  } catch {
    /* remembering a preference is best-effort */
  }
};

const clearPref = (key) => {
  try {
    if (prefs) prefs.removeItem(key);
  } catch {
    /* ditto */
  }
};

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );

const dash = (value) => (value === null || value === undefined || value === '' ? '—' : value);

function shortHash(hash) {
  if (!hash || hash.length < 20) return hash || '—';
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

function copyButton(value, label = 'copy') {
  return `<button class="copy" type="button" data-copy="${esc(value)}">${esc(label)}</button>`;
}

function addrHtml(address, explorer) {
  if (!address) return '<span class="dim">not set</span>';
  const link = explorer
    ? `<a href="${esc(explorer)}/address/${esc(address)}" target="_blank" rel="noreferrer noopener">${esc(address)}</a>`
    : esc(address);
  return `<span class="addr mono wrap">${link}${copyButton(address)}</span>`;
}

function hashHtml(hash) {
  if (!hash) return '<span class="dim">—</span>';
  return `<span class="addr mono" title="${esc(hash)}">${esc(shortHash(hash))}${copyButton(hash)}</span>`;
}

function card({ title, badge = '', body, wide = false }) {
  return `
    <section class="card${wide ? ' wide' : ''}">
      <div class="card-head">
        <h2 class="card-title">${esc(title)}</h2>
        ${badge}
      </div>
      ${body}
    </section>`;
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => node.classList.remove('show'), 1600);
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  await loadIdentity();
  try {
    const response = await fetch('/api/chains');
    const data = await response.json();
    if (!response.ok || data.ok === false) {
      // Most often a 401 from Cloudflare Access: say so instead of drawing an
      // empty chain picker that looks like a bug.
      showError(data.error || `Could not load chain list (HTTP ${response.status})`, data.detail || data.hint || '');
      return;
    }
    state.chains = data.chains || [];
    renderChainOptions();
    restoreFromHash();
    await inspect();
  } catch (error) {
    showError('Could not load chain list', error.message);
  }
}

/**
 * Show who the current Access session belongs to, when Access is configured.
 * Never fails loudly: on an open deployment (or a dev server without the
 * route) the chip simply stays hidden.
 */
async function loadIdentity() {
  const chip = $('#auth-chip');
  if (!chip) return;
  try {
    const response = await fetch('/api/whoami');
    if (!response.ok) return;
    const data = await response.json();
    if (data.access !== 'enforced') return;
    chip.textContent = data.email ? `signed in · ${data.email}` : 'signed in';
    chip.classList.remove('hidden');
  } catch {
    /* identity is cosmetic */
  }
}

function renderChainOptions() {
  const select = $('#chain');
  select.innerHTML = state.chains
    .map((chain) => `<option value="${esc(chain.key)}">${esc(chain.name)} · ${chain.chainId}</option>`)
    .join('');
  select.addEventListener('change', () => {
    state.chain = state.chains.find((chain) => chain.key === select.value);
    $('#address').value = state.chain.presets[0]?.address || '';
    renderPresets();
    inspect();
  });
}

function renderPresets() {
  const container = $('#presets');
  const presets = state.chain?.presets || [];
  container.innerHTML = presets
    .map(
      (preset) => `
      <button class="chip" type="button" data-address="${esc(preset.address)}"
        title="${esc(preset.note || '')}"
        aria-pressed="${$('#address').value.toLowerCase() === preset.address.toLowerCase()}">
        ${esc(preset.label)}
      </button>`,
    )
    .join('');
}

function restoreFromHash() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const chainKey = params.get('chain');
  const chain = state.chains.find((entry) => entry.key === chainKey) || state.chains[0];
  state.chain = chain;
  $('#chain').value = chain.key;
  $('#address').value = params.get('address') || chain.presets[0]?.address || '';
  $('#watch').value = params.get('watch') || '';
  renderPresets();
}

function writeHash() {
  const params = new URLSearchParams();
  params.set('chain', state.chain.key);
  params.set('address', $('#address').value.trim());
  if ($('#watch').value.trim()) params.set('watch', $('#watch').value.trim());
  history.replaceState(null, '', `#${params.toString()}`);
}

/* ------------------------------------------------------------------ scan */

async function inspect() {
  const address = $('#address').value.trim();
  const chain = state.chain;
  if (!chain) return;

  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    $('#address').classList.add('invalid');
    showError('That is not an address', `Expected 20 hex bytes, got "${address}"`);
    return;
  }
  $('#address').classList.remove('invalid');
  hideError();
  writeHash();

  if (state.loading) return;
  state.loading = true;
  const button = $('#refresh');
  button.disabled = true;
  button.textContent = 'Scanning…';

  if (state.direct) {
    await inspectDirect(address);
    state.loading = false;
    button.disabled = false;
    button.textContent = 'Refresh';
    return;
  }

  try {
    const params = new URLSearchParams({ chain: chain.key, address });
    const watch = $('#watch').value.trim();
    if (/^0x[0-9a-fA-F]{40}$/.test(watch)) params.set('watch', watch);
    const scenario = $('#scenario').value;
    params.set('scenario', scenario);

    const response = await fetch(`/api/scan?${params.toString()}`);
    const data = await response.json();
    if (!data.ok) throw Object.assign(new Error(data.error || 'scan failed'), { detail: data.detail, hint: data.hint });

    state.scan = data.scan;
    render(data);
  } catch (error) {
    showError(error.message || 'Scan failed', [error.detail, error.hint].filter(Boolean).join(' — '));
  } finally {
    state.loading = false;
    button.disabled = false;
    button.textContent = 'Refresh';
  }
}

/**
 * Scan in the browser: same library, different network path.
 * The Worker's egress may be blocked while the user's browser is not.
 */
async function inspectDirect(address) {
  hideError();
  const chain = state.chain;

  if (typeof window.directScan !== 'function') {
    showError(
      'Browser-direct mode is not available',
      '/direct.js did not load. Reload the page; if it still fails, untick "Read chain in my browser".',
    );
    return;
  }

  try {
    const endpointsResponse = await fetch(`/api/endpoints?chain=${encodeURIComponent(chain.key)}`);
    const endpointsBody = await endpointsResponse.json();
    if (!endpointsBody.ok) throw new Error(endpointsBody.error || 'could not read RPC endpoints');

    const result = await window.directScan({
      chain: chain.key,
      address,
      endpoints: endpointsBody.endpoints,
      watch: $('#watch').value.trim() || undefined,
      lookback: 50000,
    });

    render({
      ok: true,
      scan: result.scan,
      demo: false,
      direct: true,
      endpoint: result.endpoint,
      attempts: result.attempts,
    });
  } catch (error) {
    const attempts = (error.attempts || [])
      .map((attempt) => `${attempt.endpoint}: ${attempt.error || 'failed'}`)
      .join(' · ');
    showError(
      'Could not read the chain from this browser',
      [error.message, attempts].filter(Boolean).join(' — '),
    );
  }
}

/* ------------------------------------------------------------------ render */

function render(payload) {
  // Kept so pin/clear-pin can re-render without another network round trip.
  state.scanPayload = payload;
  const scan = payload.scan;
  $('#placeholder').classList.add('hidden');
  $('#results').classList.remove('hidden');
  $('#demo-banner').classList.toggle('hidden', !payload.demo);
  $('#scenario-wrap').classList.toggle('hidden', !payload.demo);

  const directBanner = $('#direct-banner');
  directBanner.classList.toggle('hidden', !payload.direct);
  if (payload.direct) {
    $('#direct-endpoint').textContent = payload.endpoint || '—';
  }

  $('#mode-badge').textContent = payload.demo
    ? `demo · ${payload.scenario}`
    : payload.direct
      ? 'browser-direct'
      : 'live';
  $('#mode-badge').className = `badge ${payload.demo ? 'warn' : 'ok'}`;

  $('#last-scan').textContent = `scanned ${new Date(scan.fetchedAt).toLocaleTimeString()} · ${scan.latencyMs}ms`;
  $('#raw-json').textContent = JSON.stringify(payload, null, 2);

  renderMeta(scan);
  $('#grid').innerHTML = [
    renderFindings(scan),
    renderProxyIdentity(scan),
    renderAdmin(scan),
    renderImplementation(scan),
    renderToken(scan),
    renderRoles(scan),
    renderSlots(scan),
    renderHistory(scan),
    renderWatch(scan),
  ]
    .filter(Boolean)
    .join('');

  bindCardActions(scan);
}

function renderMeta(scan) {
  const counts = scan.findings.reduce((acc, finding) => {
    acc[finding.severity] = (acc[finding.severity] || 0) + 1;
    return acc;
  }, {});
  const severitySummary = ['critical', 'high', 'medium', 'low', 'info']
    .filter((severity) => counts[severity])
    .map((severity) => `${counts[severity]} ${severity}`)
    .join(' · ');

  $('#meta').innerHTML = `
    <span><b>${esc(scan.chain.name)}</b> <span class="dot">·</span> chain ${scan.chain.chainId}</span>
    <span>block <b>${scan.blockNumber?.toLocaleString('en-US') ?? '—'}</b></span>
    <span>proxy code <b>${scan.contract.codeSize.toLocaleString('en-US')} B</b></span>
    <span>impl code <b>${scan.implementation.codeSize.toLocaleString('en-US')} B</b></span>
    <span>findings <b>${severitySummary || 'none'}</b></span>
  `;
}

function renderFindings(scan) {
  const findings = scan.findings;
  const worst = findings[0]?.severity;
  const badgeTone = worst === 'critical' || worst === 'high' ? 'bad' : worst === 'medium' ? 'warn' : 'ok';
  const badge = `<span class="badge ${badgeTone}">${findings.length} finding${findings.length === 1 ? '' : 's'}</span>`;

  const body = findings.length
    ? `<div class="findings">${findings
        .map(
          (finding) => `
        <article class="finding" data-sev="${esc(finding.severity)}">
          <div class="finding-head">
            <span class="sev">${esc(finding.severity)}</span>
            <h3>${esc(finding.title)}</h3>
          </div>
          <p>${esc(finding.detail)}</p>
          ${finding.hint ? `<div class="hint">${esc(finding.hint)}</div>` : ''}
        </article>`,
        )
        .join('')}</div>`
    : '<p class="empty-state">No structural problems detected in this pass.</p>';

  return card({ title: 'Security signals', badge, body, wide: true });
}

function renderProxyIdentity(scan) {
  const standard = scan.proxy.standard;
  const labels = {
    'zos-legacy': ['legacy zOS slots', 'accent'],
    eip1967: ['EIP-1967 slots', 'accent'],
    mixed: ['both slot families', 'bad'],
    none: ['no proxy pointers', 'warn'],
  };
  const [label, tone] = labels[standard] || ['unknown', 'warn'];
  const selectors = scan.proxy.selectors;
  const selectorsHtml = selectors
    ? `<div class="selectors">
        ${Object.entries(selectors)
          .map(
            ([name, present]) =>
              `<span class="sel ${present ? 'present' : 'absent'}" title="${present ? 'selector found in runtime bytecode' : 'selector not found'}">${esc(name)}</span>`,
          )
          .join('')}
      </div>`
    : '<span class="dim">bytecode not readable</span>';

  return card({
    title: 'Proxy identity',
    badge: `<span class="badge ${tone}">${esc(label)}</span>`,
    body: `
      <dl class="kv">
        <dt>Address</dt><dd>${addrHtml(scan.address, scan.chain.explorer)}</dd>
        <dt>Proxy code</dt><dd>${scan.contract.codeSize} bytes</dd>
        <dt>Code hash</dt><dd>${hashHtml(scan.contract.codeHash)}</dd>
        <dt>Admin slot</dt><dd>${scan.proxy.signals.adminSlotMatchesGetter ? '<span class="badge ok">getter agrees</span>' : '<span class="badge bad">getter disagrees</span>'}</dd>
        <dt>Impl. slot</dt><dd>${scan.proxy.signals.slotMatchesGetter ? '<span class="badge ok">getter agrees</span>' : '<span class="badge bad">getter disagrees</span>'}</dd>
      </dl>
      <div class="section-label">Admin selectors in runtime code</div>
      ${selectorsHtml}
    `,
  });
}

function renderAdmin(scan) {
  const admin = scan.admin;
  const kindBadge =
    admin.kind === 'eoa'
      ? '<span class="badge bad">single EOA</span>'
      : admin.kind === 'contract'
        ? '<span class="badge ok">contract</span>'
        : '<span class="badge bad">unset</span>';

  const body = `
    <dl class="kv">
      <dt>Authority</dt><dd>${addrHtml(admin.address, scan.chain.explorer)}</dd>
      <dt>Type</dt><dd>${kindBadge}</dd>
      <dt>Code</dt><dd>${admin.isContract ? `${admin.codeSize} bytes` : '<span class="dim">no code — externally owned</span>'}</dd>
      <dt>Can</dt><dd class="muted" style="font-size:12.5px">upgradeTo · upgradeToAndCall · changeAdmin — and nothing else through this proxy</dd>
    </dl>
    <p class="empty-state" style="margin-top:12px;font-size:12px">
      The admin cannot fall through to token logic: <code class="mono">_willFallback()</code> reverts
      when <code class="mono">msg.sender == admin</code>. That protects the operator from calling
      <code class="mono">transfer</code> by accident — it does not limit upgrade power.
    </p>`;

  return card({ title: 'Upgrade authority', badge: kindBadge, body });
}

function renderImplementation(scan) {
  const impl = scan.implementation;
  const pinKey = pinStorageKey(scan);
  const pinned = readPref(pinKey);
  const matches = pinned && pinned === impl.codeHash;

  let pinBadge = '';
  if (pinned) {
    pinBadge = matches
      ? '<span class="badge ok">hash matches pin</span>'
      : '<span class="badge bad">hash CHANGED since pin</span>';
  }

  const body = `
    <dl class="kv">
      <dt>Address</dt><dd>${addrHtml(impl.address, scan.chain.explorer)}</dd>
      <dt>Code</dt><dd>${impl.isContract ? `${impl.codeSize.toLocaleString('en-US')} bytes` : '<span class="badge bad">no code</span>'}</dd>
      <dt>Code hash</dt><dd>${hashHtml(impl.codeHash)}</dd>
    </dl>
    <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <button class="ghost" type="button" data-pin="${esc(impl.codeHash || '')}">
        ${pinned ? 'Re-pin current hash' : 'Pin current hash'}
      </button>
      ${pinned ? '<button class="ghost" type="button" data-unpin="1">Clear pin</button>' : ''}
      ${pinBadge}
    </div>
    <p class="empty-state" style="margin-top:10px;font-size:12px">
      Pinning stores this bytecode hash in your browser. A later scan that returns a different
      hash means the implementation was swapped — exactly what an upgrade looks like.
    </p>`;

  return card({ title: 'Implementation', badge: pinBadge, body });
}

function renderToken(scan) {
  const token = scan.token;
  const symbol = token.symbol || '';
  const missing = !token.name && !token.symbol;

  const badge = token.paused ? '<span class="badge bad">paused</span>' : missing
    ? '<span class="badge warn">no ERC-20 answers</span>'
    : '<span class="badge ok">responding</span>';

  const body = missing
    ? `<p class="empty-state">The implementation did not answer basic ERC-20 getters through the proxy.
         That is normal for a proxy with no implementation, and suspicious for a live token.</p>
       <dl class="kv"><dt>Errors</dt><dd class="mono" style="font-size:11.5px">${esc(Object.keys(token.errors).join(', ') || 'none')}</dd></dl>`
    : `
      <div class="big">${esc(token.totalSupplyFormatted ?? '—')} <span class="muted" style="font-size:13px">${esc(symbol)}</span></div>
      <div class="dim" style="font-size:11.5px;margin-top:2px">total supply, ${esc(dash(token.decimals))} decimals</div>
      <dl class="kv" style="margin-top:14px">
        <dt>Name</dt><dd>${esc(dash(token.name))}</dd>
        <dt>Symbol</dt><dd class="mono">${esc(dash(token.symbol))}</dd>
        <dt>Currency</dt><dd class="mono">${esc(dash(token.currency))}</dd>
        <dt>Version</dt><dd class="mono">${esc(dash(token.version))}</dd>
        <dt>Paused</dt><dd>${token.paused === null ? '<span class="dim">n/a</span>' : token.paused ? '<span class="badge bad">true</span>' : '<span class="badge ok">false</span>'}</dd>
      </dl>`;

  return card({ title: 'Token state (via delegatecall)', badge, body });
}

function renderRoles(scan) {
  const roles = scan.roles;
  const entries = [
    ['Owner', roles.owner],
    ['Master minter', roles.masterMinter],
    ['Pauser', roles.pauser],
    ['Blacklister', roles.blacklister],
  ];

  const sameAsAdmin = (address) =>
    address && scan.admin.address && address.toLowerCase() === scan.admin.address.toLowerCase();

  const body = `<div class="roles">${entries
    .map(
      ([name, address]) => `
      <div class="role">
        <span class="role-name">${esc(name)}</span>
        <span>${addrHtml(address, scan.chain.explorer)}${
          sameAsAdmin(address) ? ' <span class="badge warn">= admin</span>' : ''
        }</span>
      </div>`,
    )
    .join('')}</div>
    <p class="empty-state" style="margin-top:12px;font-size:12px">
      These are the token's own privileged roles. They cannot upgrade code, but they can pause
      transfers, blacklist addresses and mint within minter allowances.
    </p>`;

  return card({ title: 'Token roles', body });
}

function renderSlots(scan) {
  const slotRow = (label, slot, word, decoded, tone) => {
    const empty = !decoded;
    return `<tr>
      <td class="tag">${esc(label)}</td>
      <td>${esc(shortHash(slot))}${copyButton(slot)}</td>
      <td class="${empty ? 'empty' : ''}">${empty ? 'empty' : esc(shortHash(word || ''))}</td>
      <td class="${empty ? 'empty' : ''}">${empty ? '—' : esc(decoded)}</td>
    </tr>`;
  };

  const body = `
    <div class="section-label">Legacy zOS slots (what this contract actually uses)</div>
    <table>
      <thead><tr><th>Pointer</th><th>Slot</th><th>Raw word</th><th>Decoded</th></tr></thead>
      <tbody>
        ${slotRow('implementation', scan.proxy.legacy.implementationSlot, scan.proxy.legacy.implementationWord, scan.proxy.legacy.implementation)}
        ${slotRow('admin', scan.proxy.legacy.adminSlot, scan.proxy.legacy.adminWord, scan.proxy.legacy.admin)}
      </tbody>
    </table>
    <div class="section-label">EIP-1967 slots (what generic tooling reads)</div>
    <table>
      <thead><tr><th>Pointer</th><th>Slot</th><th>Raw word</th><th>Decoded</th></tr></thead>
      <tbody>
        ${slotRow('implementation', scan.proxy.eip1967.implementationSlot, scan.proxy.eip1967.implementationWord, scan.proxy.eip1967.implementation)}
        ${slotRow('admin', scan.proxy.eip1967.adminSlot, scan.proxy.eip1967.adminWord, scan.proxy.eip1967.admin)}
        ${slotRow('beacon', scan.proxy.eip1967.beaconSlot, scan.proxy.eip1967.beaconWord, scan.proxy.eip1967.beacon)}
      </tbody>
    </table>
    <p class="empty-state" style="margin-top:12px;font-size:12px">
      An implementation pointer in the legacy slots with empty EIP-1967 slots is the expected
      fingerprint of this FiatTokenProxy build. Both families populated is not.
    </p>`;

  return card({ title: 'Storage slots', body, wide: true });
}

function renderHistory(scan) {
  const events = scan.events;
  const items = [
    ...(events.upgraded || []).map((event) => ({
      kind: 'upgraded',
      title: 'Implementation upgraded',
      address: event.implementation,
      blockNumber: event.blockNumber,
      tx: event.transactionHash,
    })),
    ...(events.adminChanged || []).map((event) => ({
      kind: 'adminChanged',
      title: `Admin changed → ${shortHash(event.newAdmin)}`,
      address: event.newAdmin,
      blockNumber: event.blockNumber,
      tx: event.transactionHash,
      previous: event.previousAdmin,
    })),
  ].sort((a, b) => (b.blockNumber || 0) - (a.blockNumber || 0));

  const badge = `<span class="badge">${items.length} event${items.length === 1 ? '' : 's'}</span>`;

  const body = items.length
    ? `<div class="timeline">${items
        .map(
          (item) => `
        <div class="tl-item" data-kind="${esc(item.kind)}">
          <span class="tl-dot"></span>
          <div>
            <div class="tl-title">${esc(item.title)}</div>
            <div class="tl-sub">
              block ${item.blockNumber?.toLocaleString('en-US') ?? '—'} ·
              <a href="${esc(scan.chain.explorer)}/tx/${esc(item.tx)}" target="_blank" rel="noreferrer noopener">${esc(shortHash(item.tx))}</a>
              ${item.kind === 'upgraded' ? ` · impl ${esc(shortHash(item.address))}` : ''}
            </div>
          </div>
        </div>`,
        )
        .join('')}</div>`
    : `<p class="empty-state">${esc(events.note || 'No upgrade events found in the scanned window.')}</p>
       <p class="empty-state" style="font-size:12px">
         Upgrades are rare, so an empty window is normal. Widen the lookback with
         <code class="mono">&amp;lookback=2000000</code> on the API for more history.
       </p>`;

  return card({
    title: 'Upgrade history',
    badge,
    body: `${body}
      <div class="meta-strip" style="border:none;margin:12px 0 0;padding:0">
        <span>window ${events.range ? `${events.range.fromBlock.toLocaleString('en-US')} → ${events.range.toBlock.toLocaleString('en-US')}` : 'unavailable'}</span>
        <span class="dim">${esc(events.range ? `${events.range.blocks.toLocaleString('en-US')} blocks` : '')}</span>
      </div>`,
    wide: true,
  });
}

function renderWatch(scan) {
  const watch = scan.watch;
  if (!watch) return '';
  const body = `
    <dl class="kv">
      <dt>Address</dt><dd>${addrHtml(watch.address, scan.chain.explorer)}</dd>
      <dt>Balance</dt><dd class="mono">${esc(watch.balanceFormatted ?? 'n/a')} ${esc(scan.token.symbol || '')}</dd>
      <dt>Blacklisted</dt><dd>${watch.blacklisted === null ? '<span class="dim">n/a</span>' : watch.blacklisted ? '<span class="badge bad">yes</span>' : '<span class="badge ok">no</span>'}</dd>
      <dt>Minter</dt><dd>${watch.minter === null ? '<span class="dim">n/a</span>' : watch.minter ? '<span class="badge warn">yes</span>' : '<span class="badge ok">no</span>'}</dd>
    </dl>`;
  return card({ title: 'Watched address', body });
}

/* ------------------------------------------------------------------ actions */

function pinStorageKey(scan) {
  return `ftpm:pin:${scan.chain.chainId}:${scan.address}`;
}

function bindCardActions(scan) {
  document.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        toast('Copied');
      } catch {
        toast('Clipboard blocked by the browser');
      }
    });
  });

  const pin = document.querySelector('[data-pin]');
  if (pin) {
    pin.addEventListener('click', () => {
      const hash = pin.dataset.pin;
      if (!hash) return;
      writePref(pinStorageKey(scan), hash);
      toast('Pinned implementation hash');
      if (state.scanPayload) render(state.scanPayload);
    });
  }

  const unpin = document.querySelector('[data-unpin]');
  if (unpin) {
    unpin.addEventListener('click', () => {
      clearPref(pinStorageKey(scan));
      toast('Pin cleared');
      if (state.scanPayload) render(state.scanPayload);
    });
  }
}

/* ------------------------------------------------------------------ errors */

function showError(title, detail) {
  $('#error-banner').classList.remove('hidden');
  $('#error-title').textContent = title;
  $('#error-detail').textContent = detail || '';
  $('#mode-badge').textContent = 'error';
  $('#mode-badge').className = 'badge bad';
}

function hideError() {
  $('#error-banner').classList.add('hidden');
}

/* ------------------------------------------------------------------ events */

$('#controls').addEventListener('submit', (event) => {
  event.preventDefault();
  inspect();
});

$('#refresh').addEventListener('click', () => inspect());

$('#presets').addEventListener('click', (event) => {
  const chip = event.target.closest('[data-address]');
  if (!chip) return;
  $('#address').value = chip.dataset.address;
  renderPresets();
  inspect();
});

$('#scenario').addEventListener('change', () => inspect());

$('#direct').addEventListener('change', (event) => {
  state.direct = event.target.checked;
  writePref('ftpm:direct', state.direct ? '1' : '0');
  toast(state.direct ? 'Reading the chain in your browser' : 'Reading via the server');
  inspect();
});

$('#address').addEventListener('input', renderPresets);

state.direct = readPref('ftpm:direct') === '1';
$('#direct').checked = state.direct;

$('#auto').addEventListener('change', (event) => {
  clearInterval(state.timer);
  if (event.target.checked) {
    state.timer = setInterval(() => inspect(), 30000);
    toast('Auto-refresh on (30s)');
  } else {
    toast('Auto-refresh off');
  }
});

boot();
