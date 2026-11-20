import { expect, it } from 'vitest';
import { marketSection, usEquityName } from './market-sections';
import type { Market } from './types';

const market = (symbol: string, dex?: string, category?: string): Market =>
  ({ symbol, dex, category, assetId: 1, szDecimals: 5, maxLeverage: 10 });

it('lists native BTC once and requires a verified US equity contract', () => {
  expect(marketSection(market('BTC'))).toBe('perp');
  expect(marketSection(market('ignp:BTC', 'ignp'))).toBeUndefined();
  expect(marketSection(market('ignp:BTC'))).toBeUndefined();
  expect(marketSection(market('xyz:NVDA', 'xyz', 'stocks'))).toBe('equity');
  expect(usEquityName(market('xyz:NVDA', 'xyz'))).toBe('NVIDIA');
  expect(marketSection(market('parx:NVDA', 'parx', 'stocks'))).toBeUndefined();
  expect(marketSection(market('xyz:SKHX', 'xyz', 'stocks'))).toBeUndefined();
  expect(marketSection(market('xyz:XYZ100', 'xyz', 'indices'))).toBeUndefined();
});
