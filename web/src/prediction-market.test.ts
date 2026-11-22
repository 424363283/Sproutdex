import { HttpTransport } from '@nktkas/hyperliquid';
import { userOutcome } from '@nktkas/hyperliquid/api/exchange';
import type { OutcomeMetaResponse } from '@nktkas/hyperliquid/api/info';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelOrder, sendOrder } from './hyperliquid';
import {
  makePredictionIntent, parsePredictionCoin, predictionAsset, predictionAvailable,
  predictionCatalog, predictionPayout, predictionTimestamp, toPredictionMarket,
} from './prediction-market';
import { predictionConversion, preparePredictionOrder } from './prediction-trading';
import type { Book } from './types';

const outcome = { outcome: 95, name: 'Sports', description: 'shortNameA:SEA|shortNameB:BOS',
  sideSpecs: [{ name: 'template:{shortNameA}' }, { name: 'template:{shortNameB}' }], quoteToken: 'USDC', venue: 'out' };
const meta: OutcomeMetaResponse = {
  outcomes: [{ ...outcome }, { ...outcome, outcome: 96 }, { ...outcome, outcome: 97, name: 'template fallback' }],
  questions: [{ question: 12, name: 'Winner', description: 'scheduledStart:20261122-0600|resolutionDeadline:20261128-0600',
    namedOutcomes: [95, 96], settledNamedOutcomes: [], fallbackOutcome: 97 }],
};
const market = toPredictionMarket(outcome, []);
const buy = { direction: 'buy', tif: 'Gtc', price: '0.51666', quantity: '22.12500' } as const;
const book: Book = { coin: '#950', time: 1000, levels: [
  [{ px: '0.4', sz: '5', n: 1 }], [{ px: '0.51', sz: '1', n: 1 }],
] };
const spot = { balances: [
  { token: 0, coin: 'USDC', hold: '13', total: '40', entryNtl: '0' },
  { coin: '+951' as const, total: '6', hold: '2', entryNtl: '1' },
], tokenToAvailableAfterMaintenance: [[0, '12']] as [number, string][] };

afterEach(() => vi.unstubAllGlobals());

describe('HIP-4 prediction markets', () => {
  it('groups multiway markets, fills template side labels, and keeps UTC event and resolution times distinct', () => {
    const catalog = predictionCatalog(meta, []);
    expect(catalog.groups).toHaveLength(1);
    expect(catalog.groups[0]).toMatchObject({ title: 'Winner', starts: Date.UTC(2026, 10, 22, 6), deadline: Date.UTC(2026, 10, 28, 6) });
    expect(catalog.byId.get(95)?.sides).toEqual(['SEA', 'BOS']);
    expect(catalog.byId.get(97)?.fallback).toBe(true);
    expect(predictionTimestamp('20260231-0000')).toBeUndefined();
  });

  it('uses canonical asset IDs for bids, shares and orders, including outcome zero', () => {
    expect(predictionAsset(95, 1)).toEqual({ coin: '#951', token: '+951', assetId: 100000951 });
    expect(parsePredictionCoin('#1')).toEqual({ id: 0, side: 1 });
    expect(parsePredictionCoin('+951')).toEqual({ id: 95, side: 1 });
    expect(parsePredictionCoin('o95')).toBeUndefined();
    expect(parsePredictionCoin('#952')).toBeUndefined();
  });

  it('checks independent balances, shared maintenance, IOC protection and payout fractions', () => {
    expect(predictionAvailable(spot, 'USDC', 'disabled')).toBe('27');
    expect(predictionAvailable(spot, 'USDC', 'unifiedAccount')).toBe('12');
    expect(predictionAvailable(spot, '+951', 'portfolioMargin')).toBe('4');
    expect(makePredictionIntent(market, 1, buy, '12')).toMatchObject({ asset: 100000951, price: '0.51666', size: '22.125', reduceOnly: false });
    expect(() => makePredictionIntent(market, 1, buy, '11')).toThrow('余额不足');
    expect(() => makePredictionIntent(market, 0, { ...buy, tif: 'Ioc' }, '100', book, 20_000)).toThrow('盘口已过期');
    expect(() => makePredictionIntent(market, 0, { ...buy, tif: 'Ioc', price: '0.5' }, '100', book, 1000)).toThrow('保护价格');
    expect(makePredictionIntent(market, 0, { ...buy, tif: 'Ioc' }, '100', book, 1000).tif).toBe('Ioc');
    expect(predictionPayout({ spec: outcome, settleFraction: '0.25', details: '' })).toEqual(['0.25', '0.75']);
  });

  it('rechecks protocol status and balances before signing an order', async () => {
    let active = true;
    const fetchInfo = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { type } = JSON.parse(String(init?.body));
      if (type === 'outcomeMeta') return Response.json(active ? meta : { outcomes: [], questions: [] });
      if (type === 'spotClearinghouseState') return Response.json(spot);
      if (type === 'userAbstraction') return Response.json('unifiedAccount');
      return Response.json(null, { status: 400 });
    });
    vi.stubGlobal('fetch', fetchInfo);
    const owner = '0x1111111111111111111111111111111111111111';
    await expect(preparePredictionOrder(owner, market, 1, buy)).resolves.toMatchObject({ asset: 100000951, size: '22.125' });
    active = false;
    await expect(preparePredictionOrder(owner, market, 1, buy)).rejects.toThrow('市场状态已变化');
  });

  it('signs native order, cancel and conversion payloads without broadcasting', async () => {
    const requests: { action: Record<string, unknown>; signature: object; expiresAfter?: number }[] = [];
    const transport = new HttpTransport({ apiUrl: 'https://exchange.invalid' });
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as (typeof requests)[number];
      requests.push(request);
      const type = request.action.type;
      if (type === 'order') return Response.json({ status: 'ok', response: { type, data: { statuses: [{ filled: { totalSz: '2', avgPx: '0.51', oid: 21 } }] } } });
      if (type === 'cancel') return Response.json({ status: 'ok', response: { type, data: { statuses: ['success'] } } });
      return Response.json({ status: 'ok', response: { type: 'default' } });
    }));
    const session = { transport, wallet: privateKeyToAccount(generatePrivateKey()) };
    const intent = makePredictionIntent(market, 1, buy, '30');
    const sale = makePredictionIntent(market, 1, { ...buy, direction: 'sell', quantity: '2' }, '4');
    const fee = { recipient: '0x1111111111111111111111111111111111111111', rateTenthsBps: 10 } as const;
    const expiry = Date.now() + 15000;
    await expect(sendOrder(session, intent, expiry)).resolves.toEqual({ kind: 'filled', oid: 21, size: '2' });
    await expect(sendOrder(session, sale, expiry, fee)).resolves.toEqual({ kind: 'filled', oid: 21, size: '2' });
    await cancelOrder(session, intent.asset, { oid: 21 }, expiry);
    const conversion = predictionConversion('splitOutcome', market, '2', spot, 'unifiedAccount')!;
    await userOutcome(session, conversion.action, { expiresAfter: expiry });
    expect(requests.map(request => request.action)).toEqual([
      { type: 'order', orders: [{ a: 100000951, b: true, p: '0.51666', s: '22.125', r: false, t: { limit: { tif: 'Gtc' } }, c: intent.cloid }], grouping: 'na' },
      { type: 'order', orders: [{ a: 100000951, b: false, p: '0.51666', s: '2', r: false, t: { limit: { tif: 'Gtc' } }, c: sale.cloid }],
        grouping: 'na', builder: { b: fee.recipient, f: fee.rateTenthsBps } },
      { type: 'cancel', cancels: [{ a: 100000951, o: 21 }] },
      { type: 'userOutcome', splitOutcome: { outcome: 95, amount: '2' } },
    ]);
    expect(requests.every(request => request.expiresAfter === expiry && request.signature)).toBe(true);
  });
});
