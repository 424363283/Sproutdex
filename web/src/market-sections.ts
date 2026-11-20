import type { Market } from './types';

// Hyperliquid's stocks category also includes overseas listings and funds.
// Use the verified contract IDs so a lookalike ticker on another venue cannot enter this list.
const usEquities = new Map([
  ['xyz:AAPL', 'Apple'],
  ['xyz:AMD', 'AMD'],
  ['xyz:AMZN', 'Amazon'],
  ['xyz:BABA', 'Alibaba'],
  ['xyz:COIN', 'Coinbase'],
  ['xyz:COST', 'Costco'],
  ['xyz:CRCL', 'Circle'],
  ['xyz:GOOGL', 'Alphabet'],
  ['xyz:HOOD', 'Robinhood'],
  ['xyz:INTC', 'Intel'],
  ['xyz:LLY', 'Eli Lilly'],
  ['xyz:META', 'Meta Platforms'],
  ['xyz:MSFT', 'Microsoft'],
  ['xyz:MSTR', 'Strategy'],
  ['xyz:MU', 'Micron'],
  ['xyz:NFLX', 'Netflix'],
  ['xyz:NVDA', 'NVIDIA'],
  ['xyz:ORCL', 'Oracle'],
  ['xyz:PLTR', 'Palantir'],
  ['xyz:RIVN', 'Rivian'],
  ['xyz:SNDK', 'Sandisk'],
  ['xyz:TSLA', 'Tesla'],
  ['xyz:TSM', 'TSMC'],
]);

export type MarketSection = 'perp' | 'equity';

export function usEquityName(market: Market) {
  return usEquities.get(market.symbol);
}

export function marketSection(market: Market): MarketSection | undefined {
  if (usEquityName(market)) return 'equity';
  if (!market.dex && !market.symbol.includes(':')) return 'perp';
}
