import type { Bar, IExternalDatafeed, IDatafeedChartApi, LibrarySymbolInfo, ResolutionString, SubscribeBarsCallback } from '../public/charting_library/charting_library';
import { barsForPeriod, chartResolutions } from './chart-feed';
import type { ChartFeedFactory } from './chart';
import { eventPairSuffix, eventRequest, type EventBar, type EventNamespace, type EventSymbol } from './event-contracts-api';
import { pollWhenVisible } from './market';

export const eventTicker = (symbol: EventSymbol) => symbol + eventPairSuffix;
const findSymbol = (ticker: string) => /^([A-Z][A-Z0-9]*)\/USDT?$/.exec(ticker)?.[1];
const intervalSeconds = (resolution: ResolutionString) => chartResolutions.includes(resolution)
  ? resolution === '1D' ? 86400 : 60 * Number(resolution) : undefined;
const maxBars = 1000;
const barLimit = (count: number) => Math.max(1, Math.min(maxBars, Math.ceil(count)));

function symbolInfo(symbol: EventSymbol): LibrarySymbolInfo {
  return {
    ticker: eventTicker(symbol), name: eventTicker(symbol), description: eventTicker(symbol) + ' 预言机',
    type: symbol === 'BTC' || symbol === 'ETH' ? 'crypto' : 'commodity', session: '24x7', timezone: 'Etc/UTC',
    exchange: 'Sprout 事件合约', listed_exchange: 'Sprout 事件合约',
    format: 'price', minmov: 1, pricescale: symbol === 'BTC' || symbol === 'ETH' ? 100 : 10000, has_intraday: true, has_daily: true,
    intraday_multipliers: ['1', '5', '15', '60', '240'], daily_multipliers: ['1'],
    supported_resolutions: chartResolutions, visible_plots_set: 'ohlc', data_status: 'streaming',
  };
}

async function loadBars(symbol: EventSymbol, seconds: number, limit: number, signal: AbortSignal, namespace?: EventNamespace, until?: number) {
  const params = new URLSearchParams({ symbol, interval: String(seconds), limit: String(limit) });
  if (until !== undefined) params.set('until', new Date(until).toISOString());
  const rows = await eventRequest<EventBar[]>('/chart?' + params, { signal, namespace });
  return rows.map(row => ({
    time: Date.parse(row.time), open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close),
  })).filter(bar => Object.values(bar).every(Number.isFinite) && bar.time > 0 && bar.open > 0 && bar.high >= bar.low);
}

type Listener = { symbol: EventSymbol; seconds: number; tick: SubscribeBarsCallback; last?: Bar; stop?: () => void };
const seriesKey = (symbol: EventSymbol, seconds: number) => symbol + '/' + seconds;

export function createEventChartFeed(cutoff: number | undefined, reset: Parameters<ChartFeedFactory>[0], report: Parameters<ChartFeedFactory>[1], namespace?: EventNamespace) {
  const lifetime = new AbortController();
  const listeners = new Map<string, Listener>();
  const latest = new Map<string, Bar>();
  let requestNumber = 0;
  let activeSeries: string | undefined;
  let paused = false;

  function start(listener: Listener) {
    if (paused || cutoff !== undefined || listener.stop || lifetime.signal.aborted) return;
    const { symbol, seconds, tick } = listener;
    const key = seriesKey(symbol, seconds);
    listener.stop = pollWhenVisible(async signal => {
      const last = listener.last ?? latest.get(key);
      const limit = last ? barLimit(Math.max(3, (Date.now() - last.time) / (seconds * 1000) + 1)) : 3;
      const bars = await loadBars(symbol, seconds, limit, signal, namespace);
      if (signal.aborted) return 2500;
      let previous = listener.last ?? latest.get(key);
      for (const bar of bars) {
        if (previous && (bar.time < previous.time || (bar.time === previous.time &&
          bar.open === previous.open && bar.high === previous.high && bar.low === previous.low && bar.close === previous.close))) continue;
        tick({ ...bar });
        listener.last = bar;
        previous = bar;
      }
      if (bars.length && activeSeries === key) report();
      return 2500;
    });
  }

  const datafeed: IExternalDatafeed & IDatafeedChartApi = {
    onReady(callback) { setTimeout(() => callback({ supported_resolutions: chartResolutions }), 0); },
    searchSymbols(_query, _exchange, _type, callback) { setTimeout(() => callback([]), 0); },
    resolveSymbol(name, resolve, reject) {
      const symbol = findSymbol(name);
      setTimeout(() => symbol ? resolve(symbolInfo(symbol)) : reject('unknown_symbol'), 0);
    },
    getBars(info, resolution, period, resolve, reject) {
      const symbol = findSymbol(info.ticker ?? info.name);
      const seconds = intervalSeconds(resolution);
      if (!symbol || !seconds) {
        setTimeout(() => resolve([], { noData: true }), 0);
        return;
      }
      const { signal } = lifetime;
      const key = seriesKey(symbol, seconds);
      const request = period.firstDataRequest ? ++requestNumber : 0;
      if (request) { activeSeries = key; report(); }
      const until = Math.min(period.to * 1000 - 1, cutoff ?? Infinity);
      const limit = barLimit(Math.max(period.countBack, (period.to - period.from) / seconds) + 1);
      void loadBars(symbol, seconds, limit, signal, namespace, until).then(history => {
        if (signal.aborted) return;
        const bars = barsForPeriod(history, period);
        if (request && request === requestNumber) {
          const last = bars.at(-1);
          if (last) latest.set(key, { ...last });
          report(last ? undefined : { symbol: eventTicker(symbol), kind: 'empty' });
        }
        resolve(bars, { noData: bars.length === 0 });
      }).catch(() => {
        if (signal.aborted) return;
        if (request && request === requestNumber) report({ symbol: eventTicker(symbol), kind: 'error' });
        reject('暂时无法加载预言机 K 线');
      });
    },
    subscribeBars(info, resolution, tick, uid) {
      const symbol = findSymbol(info.ticker ?? info.name);
      const seconds = intervalSeconds(resolution);
      if (!symbol || !seconds) return;
      listeners.get(uid)?.stop?.();
      const listener = { symbol, seconds, tick };
      listeners.set(uid, listener);
      start(listener);
    },
    unsubscribeBars(uid) {
      listeners.get(uid)?.stop?.();
      listeners.delete(uid);
    },
  };

  return {
    datafeed,
    refresh: reset,
    setPaused(value: boolean) {
      if (paused === value) return;
      paused = value;
      for (const listener of listeners.values()) {
        if (paused) { listener.stop?.(); listener.stop = undefined; }
        else start(listener);
      }
    },
    dispose() {
      lifetime.abort();
      for (const listener of listeners.values()) listener.stop?.();
      listeners.clear();
    },
  };
}
