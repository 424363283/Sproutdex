import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LibrarySymbolInfo, ResolutionString } from '../public/charting_library/charting_library';
import { createCandleStream, createChartDatafeed, historyForPeriod, tickerFor } from './chart-feed';
import type { Candle, Market } from './types';

const markets: Market[] = [
  { symbol: 'BTC', assetId: 3, szDecimals: 5, maxLeverage: 40 },
  { symbol: 'ETH', assetId: 4, szDecimals: 4, maxLeverage: 25 },
];
const symbol = (market: Market) => ({ ticker: tickerFor(market) }) as LibrarySymbolInfo;
const candle = (second: number, interval: Candle['i'] = '5m', n = 1): Candle =>
  ({ i: interval, t: second * 1000, T: second * 1000 + 299999, o: '98', h: '101', l: '95', c: '100', v: '2', n });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TradingView datafeed', () => {
  it('returns bars in milliseconds, excluding to and including older bars up to countBack', () => {
    expect(historyForPeriod([candle(300), candle(600), candle(900), candle(1200)], {
      from: 850, to: 1200, countBack: 2,
    }).map(bar => bar.time)).toEqual([600000, 900000]);
    expect(historyForPeriod([candle(300)], { from: 1, to: 299, countBack: 5 })).toEqual([]);
  });

  it('reads the requested interval and routes updates to the matching symbol and resolution', async () => {
    const stream = createCandleStream();
    const reset = vi.fn();
    const adapter = createChartDatafeed(stream, () => markets, reset, 'testnet');
    const [btc, eth] = markets;
    const btcInfo = symbol(btc!);
    const ethInfo = symbol(eth!);
    const fetch = vi.fn(async () => Response.json([candle(300, '15m'), candle(1200, '15m')]));
    vi.stubGlobal('fetch', fetch);
    try {
      await new Promise<void>((resolve, reject) => {
        adapter.datafeed.getBars(btcInfo, '15' as ResolutionString, {
          from: 250, to: 1400, countBack: 2, firstDataRequest: true,
        }, (bars, metadata) => {
          expect(metadata?.noData).toBe(false);
          expect(bars.map(bar => bar.time)).toEqual([300000, 1200000]);
          resolve();
        }, reject);
      });
      expect(fetch).toHaveBeenCalledWith('/v1/markets/BTC/candles?interval=15m', expect.any(Object));

      const btcUpdate = vi.fn();
      const ethUpdate = vi.fn();
      adapter.datafeed.subscribeBars(btcInfo, '15' as ResolutionString, btcUpdate, 'btc15', vi.fn());
      adapter.datafeed.subscribeBars(ethInfo, '5' as ResolutionString, ethUpdate, 'eth5', vi.fn());

      stream.publish({ symbol: 'BTC', candle: candle(1200, '5m') });
      stream.publish({ symbol: 'BTC', candle: candle(300, '15m') });
      stream.publish({ symbol: 'BTC', candle: candle(1200, '15m', 2) });
      stream.publish({ symbol: 'BTC', candle: candle(1200, '15m', 3) });
      stream.publish({ symbol: 'ETH', candle: candle(1500, '5m') });
      expect(btcUpdate.mock.calls.map(([bar]) => bar.time)).toEqual([1200000]);
      expect(ethUpdate.mock.calls.map(([bar]) => bar.time)).toEqual([1500000]);

      stream.publish({ symbol: 'BTC', recovered: true });
      await vi.waitFor(() => expect(reset).toHaveBeenCalledOnce());
      expect(fetch).toHaveBeenLastCalledWith('/v1/markets/BTC/candles?interval=15m', expect.any(Object));
      adapter.datafeed.unsubscribeBars('btc15');
      stream.publish({ symbol: 'BTC', candle: candle(2100, '15m') });
      expect(btcUpdate).toHaveBeenCalledOnce();
    } finally {
      adapter.dispose();
    }
  });

  it('keeps the current interval visible while foreground history is empty or unavailable', async () => {
    vi.useFakeTimers();
    const stream = createCandleStream();
    const reset = vi.fn();
    const adapter = createChartDatafeed(stream, () => markets, reset, 'mainnet');
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([candle(300)]))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json([candle(600)]));
    vi.stubGlobal('fetch', fetch);
    const btc = symbol(markets[0]!);
    const read = () => new Promise<number[]>((resolve, reject) => adapter.datafeed.getBars(btc, '5' as ResolutionString, {
      from: 250, to: 1000, countBack: 2, firstDataRequest: true,
    }, bars => resolve(bars.map(bar => bar.time)), reject));
    try {
      expect(await read()).toEqual([300000]);
      adapter.setPaused(true);
      adapter.setPaused(false);
      stream.publish({ symbol: 'BTC', recovered: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(reset).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(reset).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(reset).toHaveBeenCalledOnce();
      expect(await read()).toEqual([300000, 600000]);
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      adapter.dispose();
    }
  });

  it('reports an empty initial series without letting an earlier interval or backfill override it', async () => {
    const stream = createCandleStream();
    const onIssue = vi.fn();
    const adapter = createChartDatafeed(stream, () => markets, vi.fn(), 'testnet', onIssue);
    let finishPrevious: (response: Response) => void = () => {};
    const previous = new Promise<Response>(resolve => { finishPrevious = resolve; });
    vi.stubGlobal('fetch', vi.fn((path: string) => path.endsWith('interval=5m') ? previous : Promise.resolve(Response.json([]))));
    const btc = symbol(markets[0]!);
    function read(interval: '5' | '15', firstDataRequest = true) {
      return new Promise<void>((resolve, reject) => {
        adapter.datafeed.getBars(btc, interval as ResolutionString, {
          from: 250, to: 1400, countBack: 2, firstDataRequest,
        }, () => resolve(), reject);
      });
    }

    try {
      const earlier = read('5');
      await read('15');
      expect(onIssue.mock.calls).toEqual([[{ symbol: 'BTC', kind: 'empty' }]]);
      finishPrevious(Response.json([candle(300)]));
      await earlier;
      await read('15', false);
      expect(onIssue).toHaveBeenCalledOnce();

      adapter.datafeed.subscribeBars(btc, '15' as ResolutionString, vi.fn(), 'btc15', vi.fn());
      stream.publish({ symbol: 'BTC', candle: candle(1200, '15m') });
      expect(onIssue.mock.calls).toEqual([[{ symbol: 'BTC', kind: 'empty' }], [undefined]]);
    } finally {
      adapter.dispose();
    }
  });
});
