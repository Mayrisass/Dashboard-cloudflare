// GENERATED FILE — source: src/lib/chains.js. Edit the source and run `npm run sync:web`.

/**
 * Chain presets.
 *
 * `presets` are convenience starting points (proxy addresses that are widely
 * published). The dashboard never trusts them: whatever the chain returns is
 * what gets rendered, so a wrong preset fails loudly instead of quietly.
 * Override any RPC with an env var in the Worker, e.g. RPC_ETHEREUM=...
 */

export const CHAINS = [
  {
    key: 'ethereum',
    chainId: 1,
    name: 'Ethereum',
    short: 'ETH',
    nativeSymbol: 'ETH',
    explorer: 'https://etherscan.io',
    rpc: 'https://cloudflare-eth.com',
    rpcFallbacks: ['https://ethereum-rpc.publicnode.com', 'https://eth.llamarpc.com'],
    accent: '#627eea',
    presets: [
      { label: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', note: 'Centre / Circle native USDC proxy' },
    ],
  },
  {
    key: 'polygon',
    chainId: 137,
    name: 'Polygon',
    short: 'POL',
    nativeSymbol: 'POL',
    explorer: 'https://polygonscan.com',
    rpc: 'https://polygon-bor-rpc.publicnode.com',
    rpcFallbacks: ['https://polygon.llamarpc.com'],
    accent: '#8247e5',
    presets: [
      { label: 'USDC.e', address: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', note: 'Bridged FiatTokenProxy' },
      { label: 'USDC (native)', address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', note: 'Not a FiatTokenProxy — useful contrast' },
    ],
  },
  {
    key: 'arbitrum',
    chainId: 42161,
    name: 'Arbitrum One',
    short: 'ARB',
    nativeSymbol: 'ETH',
    explorer: 'https://arbiscan.io',
    rpc: 'https://arb1.arbitrum.io/rpc',
    rpcFallbacks: ['https://arbitrum.llamarpc.com'],
    accent: '#28a0f0',
    presets: [
      { label: 'USDC.e', address: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', note: 'Bridged FiatTokenProxy' },
      { label: 'USDC (native)', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', note: 'Not a FiatTokenProxy — useful contrast' },
    ],
  },
  {
    key: 'optimism',
    chainId: 10,
    name: 'OP Mainnet',
    short: 'OP',
    nativeSymbol: 'ETH',
    explorer: 'https://optimistic.etherscan.io',
    rpc: 'https://mainnet.optimism.io',
    rpcFallbacks: ['https://optimism.llamarpc.com'],
    accent: '#ff0420',
    presets: [
      { label: 'USDC.e', address: '0x7F5c764cBc14f9669B88837ca1490cCa17c31607', note: 'Bridged FiatTokenProxy' },
      { label: 'USDC (native)', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', note: 'Not a FiatTokenProxy — useful contrast' },
    ],
  },
  {
    key: 'base',
    chainId: 8453,
    name: 'Base',
    short: 'BASE',
    nativeSymbol: 'ETH',
    explorer: 'https://basescan.org',
    rpc: 'https://mainnet.base.org',
    rpcFallbacks: ['https://base.llamarpc.com'],
    accent: '#0052ff',
    presets: [
      { label: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', note: 'Native USDC on Base' },
    ],
  },
  {
    key: 'avalanche',
    chainId: 43114,
    name: 'Avalanche C-Chain',
    short: 'AVAX',
    nativeSymbol: 'AVAX',
    explorer: 'https://snowtrace.io',
    rpc: 'https://api.avax.network/ext/bc/C/rpc',
    rpcFallbacks: ['https://avalanche-c-chain-rpc.publicnode.com'],
    accent: '#e84142',
    presets: [
      { label: 'USDC', address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', note: 'Native USDC on Avalanche' },
    ],
  },
];

export function chainByKey(key) {
  return CHAINS.find((chain) => chain.key === key) || null;
}

export function chainById(chainId) {
  return CHAINS.find((chain) => chain.chainId === Number(chainId)) || null;
}

/** Public, non-secret description of a chain for the UI. */
export function publicChain(chain) {
  return {
    key: chain.key,
    chainId: chain.chainId,
    name: chain.name,
    short: chain.short,
    nativeSymbol: chain.nativeSymbol,
    explorer: chain.explorer,
    accent: chain.accent,
    presets: chain.presets,
  };
}
