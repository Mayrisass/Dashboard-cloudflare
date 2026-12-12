import { keccak256, selector, topic } from '../src/lib/keccak.js';
const checks = [
  ['keccak("")', keccak256(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
  ['impl slot', keccak256('org.zeppelinos.proxy.implementation'), '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3'],
  ['admin slot', keccak256('org.zeppelinos.proxy.admin'), '0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b'],
  ['selector admin()', selector('admin()'), '0xf851a440'],
  ['selector totalSupply()', selector('totalSupply()'), '0x18160ddd'],
  ['selector balanceOf(address)', selector('balanceOf(address)'), '0x70a08231'],
  ['selector transfer(address,uint256)', selector('transfer(address,uint256)'), '0xa9059cbb'],
  ['selector upgradeToAndCall(address,bytes)', selector('upgradeToAndCall(address,bytes)'), '0x4f1ef286'],
  ['topic Transfer', topic('Transfer(address,address,uint256)'), '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
];
let bad = 0;
for (const [name, got, want] of checks) {
  const ok = got.toLowerCase() === want.toLowerCase();
  if (!ok) bad++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : `\n  got  ${got}\n  want ${want}`));
}
console.log(bad ? `\n${bad} failure(s)` : '\nall vectors ok');
process.exit(bad ? 1 : 0);
