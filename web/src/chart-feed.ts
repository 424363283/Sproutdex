import type {
  Bar, IExternalDatafeed, IDatafeedChartApi, LibrarySymbolInfo, PeriodParams, ResolutionString, SubscribeBarsCallback,
} from '../public/charting_library/charting_library';
import type { Candle, CandleInterval, Market, Mode, SymbolName } from './types';
import { marketQuote } from './market';
import { marketSection } from './market-sections';

const intervals = {
  '1': '1m', '5': '5m', '15': '15m', '60': '1h', '240': '4h', '1D': '1d',
} as const satisfies Record<string, CandleInterval>;
export const chartResolutions = Object.keys(intervals) as ResolutionString[];
const intervalFor = (resolution: string) => intervals[resolution as keyof typeof intervals];

type Update = { symbol: SymbolName; candle: Candle } | { symbol: SymbolName; recovered: true };

export function createCandleStream() {
  const listeners = new Set<(event: Update) => void>();
  return {
    publish(event: Update) { for (const listener of listeners) listener(event); },
    subscribe(listener: (event: Update) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type CandleStream = ReturnType<typeof createCandleStream>;
export const tickerFor = (market: Market) => market.dex || !/^[A-Z0-9]+$/.test(market.symbol)
  ? 'PERP-' + market.assetId : market.symbol + marketQuote(market) + '.P';

function barFrom(candle: Candle): Bar | undefined {
  const bar = { time: candle.t, open: +candle.o, high: +candle.h, low: +candle.l, close: +candle.c, volume: +candle.v };
  return Object.values(bar).every(Number.isFinite) && bar.time > 0 && bar.open > 0 && bar.high >= bar.low ? bar : undefined;
}

export function historyForPeriod(candles: Candle[], period: Pick<PeriodParams, 'from' | 'to' | 'countBack'>): Bar[] {
  return barsForPeriod(candles.map(barFrom).filter((bar): bar is Bar => bar !== undefined), period);
}

export function barsForPeriod(history: Bar[], period: Pick<PeriodParams, 'from' | 'to' | 'countBack'>): Bar[] {
  const bars = history.filter(bar => bar.time < period.to * 1000);
  const inRange = bars.findIndex(bar => bar.time >= period.from * 1000);
  return bars.slice(Math.min(inRange < 0 ? bars.length : inRange, Math.max(0, bars.length - period.countBack)));
}

function symbolInfo(market: Market, mode: Mode): LibrarySymbolInfo {
  const exchange = mode === 'demo' ? '模拟行情' : 'Sprout 永续';
  const ticker = tickerFor(market);
  return {
    ticker, name: ticker, description: market.symbol + ' / ' + marketQuote(market) + ' 永续', type: 'crypto', session: '24x7',
    timezone: 'Etc/UTC', exchange, listed_exchange: exchange, format: 'price',
    minmov: 1, pricescale: 10 ** Math.max(2, 6 - market.szDecimals),
    has_intraday: true, has_daily: true, intraday_multipliers: ['1', '5', '15', '60', '240'],
    daily_multipliers: ['1'], supported_resolutions: chartResolutions, volume_precision: 3, data_status: 'streaming',
  };
}

export type ChartHistoryIssue = { symbol: SymbolName; kind: 'empty' | 'error' };
type HistoryResult = { candles: Candle[]; fresh: boolean };
type HistoryEntry = { candles: Candle[]; expires: number; pending?: Promise<HistoryResult> };
type ChartSeries = { symbol: SymbolName; interval: CandleInterval; id: string };

const recoveryDelays = [1_000, 3_000];

function mergeHistory(cached: Candle[], incoming: Candle[]) {
  const byTime = new Map(cached.map(candle => [candle.t, candle]));
  for (const candle of incoming) {
    if ((byTime.get(candle.t)?.n ?? -1) <= candle.n) byTime.set(candle.t, candle);
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-300);
}

export function createChartDatafeed(stream: CandleStream, markets: () => Market[], resetChart: () => void, mode: Mode,
  onHistoryIssue?: (issue: ChartHistoryIssue | undefined) => void) {
  const stop = new AbortController();
  const listeners = new Map<string, { symbol: SymbolName; interval: CandleInterval; update: SubscribeBarsCallback }>();
  const last = new Map<string, Candle>();
  const latestStream = new Map<string, Candle>();
  const history = new Map<string, HistoryEntry>();
  const find = (symbol: string) => markets().find(m => tickerFor(m) === symbol || m.symbol === symbol);
  const key = (symbol: SymbolName, interval: CandleInterval) => symbol + '/' + interval;
  const defer = (callback: () => void) => setTimeout(() => { if (!stop.signal.aborted) callback(); }, 0);
  const MAX_HISTORY_ENTRIES = 6;
  const MAX_CANDLE_ENTRIES = 48;
  let paused = false;
  let initialRequest = 0;
  let unavailableSeries: string | undefined;
  let currentSeries: ChartSeries | undefined;
  let recovery: { id: string; attempt: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  let lastRecovery: { id: string; at: number } | undefined;

  function remember<K, V>(cache: Map<K, V>, id: K, value: V, capacity: number) {
    cache.delete(id);
    cache.set(id, value);
    if (cache.size > capacity) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
  }

  function load(symbol: SymbolName, interval: CandleInterval, force = false): Promise<HistoryResult> {
    const id = key(symbol, interval);
    const entry = history.get(id) ?? { candles: [], expires: 0 };
    if (entry.pending) return entry.pending;
    if (!force && entry.expires > Date.now()) return Promise.resolve({ candles: entry.candles, fresh: true });
    const path = '/v1/markets/' + encodeURIComponent(symbol) + '/candles?interval=' + interval;
    entry.pending = fetch(path, {
      headers: { 'X-DEX-Mode': mode }, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
    }).then(async res => {
      if (!res.ok) throw new Error('行情服务暂时无法提供 K 线');
      const data = await res.json() as Candle[];
      if (!Array.isArray(data)) throw new Error('K 线响应无效');
      const incoming = data.filter(candle => candle && barFrom(candle));
      const fresh = incoming.length > 0;
      if (fresh) {
        entry.candles = mergeHistory(entry.candles, incoming);
        entry.expires = Date.now() + 3000;
      }
      return { candles: entry.candles, fresh };
    }).finally(() => { entry.pending = undefined; });
    remember(history, id, entry, MAX_HISTORY_ENTRIES);
    return entry.pending;
  }

  function cancelRecovery() {
    clearTimeout(recovery?.timer);
    recovery = undefined;
  }

  function refresh(manual = false) {
    const series = currentSeries;
    if (!series || paused || stop.signal.aborted || recovery?.id === series.id) return;
    if (!manual && lastRecovery?.id === series.id && Date.now() - lastRecovery.at < 2500) return;
    const { symbol, interval, id } = series;
    cancelRecovery();
    const run: NonNullable<typeof recovery> = { id, attempt: 0 };
    recovery = run;
    const stillCurrent = () => recovery === run && currentSeries?.id === id && !paused && !stop.signal.aborted;
    function retry() {
      if (!stillCurrent()) return;
      const delay = recoveryDelays[run.attempt++];
      if (delay === undefined) { cancelRecovery(); return; }
      run.timer = setTimeout(request, delay);
    }
    function request() {
      void load(symbol, interval, true).then(({ fresh }) => {
        if (!stillCurrent()) return;
        if (!fresh) { retry(); return; }
        recovery = undefined;
        lastRecovery = { id, at: Date.now() };
        last.delete(id);
        resetChart();
      }).catch(retry);
    }
    request();
  }

  function send(candle: Candle, subscriber: { symbol: SymbolName; interval: CandleInterval; update: SubscribeBarsCallback }) {
    const id = key(subscriber.symbol, subscriber.interval);
    const previous = last.get(id);
    if (previous && (candle.t < previous.t || (candle.t === previous.t && candle.n < previous.n))) return;
    const data = barFrom(candle);
    if (!data) return;
    remember(last, id, candle, MAX_CANDLE_ENTRIES);
    subscriber.update(data);
    if (unavailableSeries === id) {
      unavailableSeries = undefined;
      onHistoryIssue?.(undefined);
    }
  }

  const unsubscribe = stream.subscribe(event => {
    if (paused) return;
    if ('recovered' in event) {
      if (currentSeries?.symbol === event.symbol) refresh();
      return;
    }
    const interval = event.candle.i ?? '1m';
    const id = key(event.symbol, interval);
    const previous = latestStream.get(id);
    if (previous && (event.candle.t < previous.t || (event.candle.t === previous.t && event.candle.n < previous.n))) return;
    const candle = event.candle;
    remember(latestStream, id, candle, MAX_CANDLE_ENTRIES);
    if (previous && previous.t === candle.t && previous.o === candle.o && previous.h === candle.h &&
      previous.l === candle.l && previous.c === candle.c && previous.v === candle.v) return;
    for (const listener of listeners.values()) {
      if (listener.symbol === event.symbol && listener.interval === interval) send(event.candle, listener);
    }
  });

  const datafeed: IExternalDatafeed & IDatafeedChartApi = {
    onReady(callback) {
      defer(() => callback({ supported_resolutions: chartResolutions, supports_marks: false, supports_timescale_marks: false }));
    },
    searchSymbols(query, _exchange, _type, callback) {
      const term = query.toLowerCase();
      defer(() => callback(markets().filter(m => marketSection(m) && (m.symbol + ' ' + tickerFor(m)).toLowerCase().includes(term)).map(m => {
        const info = symbolInfo(m, mode);
        return { symbol: info.name, full_name: info.name, description: info.description, exchange: info.exchange, type: info.type, ticker: info.ticker };
      })));
    },
    resolveSymbol(name, resolve, reject) {
      const market = find(name);
      defer(() => market ? resolve(symbolInfo(market, mode)) : reject('unknown_symbol'));
    },
    getBars(info, resolution, period, resolve, reject) {
      const market = find(info.ticker ?? info.name);
      const interval = intervalFor(resolution);
      if (!market || !interval) {
        defer(() => resolve([], { noData: true }));
        return;
      }
      const request = period.firstDataRequest ? ++initialRequest : 0;
      const id = key(market.symbol, interval);
      if (request && currentSeries?.id !== id) {
        cancelRecovery();
        currentSeries = { symbol: market.symbol, interval, id };
      }
      if (request && unavailableSeries && unavailableSeries !== id) {
        unavailableSeries = undefined;
        onHistoryIssue?.(undefined);
      }
      const report = (kind?: ChartHistoryIssue['kind']) => {
        if (!request || request !== initialRequest || stop.signal.aborted) return;
        const live = latestStream.get(id);
        if (live && barFrom(live)) kind = undefined;
        unavailableSeries = kind ? id : undefined;
        onHistoryIssue?.(kind ? { symbol: market.symbol, kind } : undefined);
      };
      const emit = (loaded: Candle[]) => {
        if (stop.signal.aborted) return;
        const live = latestStream.get(id);
        const candles = live && barFrom(live) ? mergeHistory(loaded, [live]) : loaded;
        const bars = historyForPeriod(candles, period);
        const latestTime = bars.at(-1)?.time;
        const latest = latestTime ? candles.find(bar => bar.t === latestTime) : undefined;
        const previous = last.get(id);
        if (latest && period.firstDataRequest && (
          !previous || previous.t < latest.t || (previous.t === latest.t && previous.n <= latest.n)
        )) remember(last, id, latest, MAX_CANDLE_ENTRIES);
        resolve(bars, { noData: bars.length === 0 });
        report(bars.length ? undefined : 'empty');
      };
      void load(market.symbol, interval).then(({ candles }) => emit(candles)).catch(error => {
        if (!stop.signal.aborted) {
          const cached = history.get(id)?.candles;
          if (cached?.length) { emit(cached); return; }
          reject(error instanceof Error ? error.message : 'K 线加载失败');
          report('error');
        }
      });
    },
    subscribeBars(info, resolution, onTick, uid) {
      const market = find(info.ticker ?? info.name);
      const interval = intervalFor(resolution);
      if (!market || !interval) return;
      const listener = { symbol: market.symbol, interval, update: onTick };
      listeners.set(uid, listener);
      const candle = latestStream.get(key(market.symbol, interval));
      if (candle) defer(() => { if (listeners.get(uid) === listener) send(candle, listener); });
    },
    unsubscribeBars(uid) { listeners.delete(uid); },
  };

  return {
    datafeed,
    refresh: () => refresh(true),
    setPaused(value: boolean) {
      if (paused === value) return;
      paused = value;
      if (paused) {
        cancelRecovery();
        lastRecovery = undefined;
      } else refresh();
    },
    dispose() { stop.abort(); cancelRecovery(); listeners.clear(); history.clear(); latestStream.clear(); last.clear(); unsubscribe(); },
  };
}
