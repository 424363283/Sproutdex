import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { DEMO_ACCOUNT, simulateOrder } from './demo';
import { estimateMarketExecution, iocPrice, makeIntent } from './order';
import type { Book, Draft, Market } from './types';

const btc: Market = { symbol: 'BTC', assetId: 3, szDecimals: 5, maxLeverage: 40 };
const book: Book = { coin: 'BTC', time: 1, levels: [
  [{ px: '63500', sz: '0.01', n: 1 }],
  [{ px: '63501', sz: '0.002', n: 1 }, { px: '63900', sz: '0.01', n: 1 }],
] };
const draft: Draft = { side: 'buy', kind: 'limit', price: '63000.00', size: '0.00100', slippage: '0.5', reduceOnly: false };

describe('HyperCore order validation', () => {
  it('canonicalizes decimal strings and keeps the testnet metadata ID', () => {
    expect(makeIntent(draft, btc, book, true)).toMatchObject({ asset: 3, price: '63000', size: '0.001', tif: 'Gtc' });
    expect(() => makeIntent({ ...draft, price: '63000.1' }, btc, book, false)).toThrow('价格精度');
    expect(() => makeIntent({ ...draft, size: '0.001001' }, btc, book, false)).toThrow('数量最多');
    expect(() => makeIntent({ ...draft, size: '0.00001' }, btc, book, false)).toThrow('至少为 10 USDC');
  });
  it('uses the HIP-3 asset ID and its quote currency rules for orders', () => {
    const market: Market = { symbol: 'parx:NVDA', dex: 'parx', quote: 'USDPR', assetId: 2690001, szDecimals: 2, maxLeverage: 10 };
    expect(makeIntent({ ...draft, price: '200.5', size: '0.01' }, market, undefined, true))
      .toMatchObject({ symbol: 'parx:NVDA', asset: 2690001, price: '200.5', size: '0.01' });
  });
  it('rounds IOC toward the strict slippage bound and blocks stale quotes', () => {
    expect(iocPrice(book, 'buy', '0.5', btc)).toBe('63818');
    expect(iocPrice(book, 'sell', '0.5', btc)).toBe('63183');
    expect(() => makeIntent({ ...draft, kind: 'market' }, btc, book, true)).toThrow('过期');
  });
  it('converts quote-amount orders without rounding size up and estimates market depth slippage', () => {
    expect(makeIntent({ ...draft, size: '100', sizeUnit: 'quote' }, btc, book, false).size).toBe('0.00158');
    expect(estimateMarketExecution(book, 'buy', new Decimal('0.003'), new Decimal('64000'))?.slippage).toBeCloseTo(0.20945, 4);
    expect(estimateMarketExecution(book, 'buy', new Decimal('0.003'), new Decimal('63800'))).toBeUndefined();
  });

  it('validates and encodes opening-order protection without allowing it on reduce-only orders', () => {
    const protectedDraft = { ...draft, protect: true, takeProfit: '66000', stopLoss: '60000' };
    const result = makeIntent(protectedDraft, btc, book, false);
    expect(result.protection).toEqual([
      { kind: 'tp', triggerPrice: '66000', price: '59400', cloid: expect.stringMatching(/^0x[0-9a-f]{32}$/) },
      { kind: 'sl', triggerPrice: '60000', price: '54000', cloid: expect.stringMatching(/^0x[0-9a-f]{32}$/) },
    ]);
    expect(() => makeIntent({ ...protectedDraft, reduceOnly: true }, btc, book, false)).toThrow('只减仓');
    expect(() => makeIntent({ ...protectedDraft, side: 'sell' }, btc, book, false)).toThrow('止盈价应低于主单价格');
  });

  it('models a partial IOC fill and a reduce-only close without opening the opposite position', () => {
    const open = makeIntent({ ...draft, kind: 'market', size: '0.003' }, btc, book, false);
    const partly = simulateOrder(DEMO_ACCOUNT, open, book, 1, 5);
    expect(partly.executed).toBe('0.002');
    expect(partly.resting).toBe(false);
    expect(partly.data.positions[0]?.szi).toBe('0.002');
    const close = makeIntent({ ...draft, kind: 'market', size: '0.003', side: 'sell', reduceOnly: true }, btc, book, false);
    const closed = simulateOrder(partly.data, close, book, 2, 5);
    expect(closed.data.positions).toHaveLength(0);
    expect(closed.data.fills).toHaveLength(2);
  });
});
