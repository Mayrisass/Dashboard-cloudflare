import { scanProxy, EIP1967_IMPLEMENTATION_SLOT, EIP1967_ADMIN_SLOT, EIP1967_BEACON_SLOT } from '../src/lib/fiat-token.js';
import { createMockFetch } from '../src/lib/mock-rpc.js';
import { chainByKey } from '../src/lib/chains.js';

const chain = chainByKey('ethereum');
const addr = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
let fails = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : `\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`}`);
};

check('EIP1967 impl slot', EIP1967_IMPLEMENTATION_SLOT, '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc');
check('EIP1967 admin slot', EIP1967_ADMIN_SLOT, '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103');
check('EIP1967 beacon slot', EIP1967_BEACON_SLOT, '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50');

const std = await scanProxy(chain, addr, { fetchImpl: createMockFetch('standard'), demo: true });
check('standard: name', std.token.name, 'Demo USD Coin');
check('standard: symbol', std.token.symbol, 'dUSDC');
check('standard: decimals', std.token.decimals, 6);
check('standard: supply formatted', std.token.totalSupplyFormatted, '26,150,000,000');
check('standard: proxy standard', std.proxy.standard, 'zos-legacy');
check('standard: impl', std.implementation.address, '0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d');
check('standard: admin kind', std.admin.kind, 'contract');
check('standard: selectors.upgradeTo', std.proxy.selectors.upgradeTo, true);
check('standard: code hash present', std.implementation.codeHash?.length, 66);
check('standard: upgraded events', std.events.upgraded.length, 1);
check('standard: adminChanged events', std.events.adminChanged.length, 1);
check('standard: severities', [...new Set(std.findings.map(f => f.severity))], ['low', 'info']);
console.log('  findings:', std.findings.map(f => `${f.severity}: ${f.title}`).join(' | '));

const eoa = await scanProxy(chain, addr, { fetchImpl: createMockFetch('eoa'), demo: true });
check('eoa: admin kind', eoa.admin.kind, 'eoa');
check('eoa: top finding', eoa.findings[0].title, 'Upgrade authority is a single EOA');

const mixed = await scanProxy(chain, addr, { fetchImpl: createMockFetch('mixed'), demo: true });
check('mixed: standard', mixed.proxy.standard, 'mixed');
check('mixed: top severity', mixed.findings[0].severity, 'critical');

const withWatch = await scanProxy(chain, addr, { fetchImpl: createMockFetch('standard'), watchAddress: '0x9a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d' });
check('watch: balance formatted', withWatch.watch.balanceFormatted, '1,500,000');
check('watch: blacklisted', withWatch.watch.blacklisted, false);

const dead = await scanProxy(chain, '0x0000000000000000000000000000000000000001', { fetchImpl: async () => new Response(JSON.stringify({ jsonrpc:'2.0', id:0, result:'0x' })) });
check('dead: isContract', dead.contract.isContract, false);
check('dead: critical finding', dead.findings[0].severity, 'critical');
check('dead: latency present', typeof dead.latencyMs, 'number');

console.log(fails ? `\n${fails} failure(s)` : '\nall scan checks ok');
process.exit(fails ? 1 : 0);
