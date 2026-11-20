import { useEffect, useSyncExternalStore } from 'react';
import { bookForDisplay, type DisplayBook } from './book-display';
import type { CandleStream } from './chart-feed';
import { pollWhenVisible } from './market';
import type { Book, Candle, MarketContext, MarketFrame, Mode, SymbolName, TapeTrade } from './types';

type Snapshot = { symbol?: SymbolName; stale: boolean; book?: DisplayBook; executionBook?: Book; context?: MarketContext; trades: TapeTrade[] };
const EMPTY: Snapshot = { stale: true, trades: [] };
const PAINT_INTERVAL_MS = 100;
const BOOK_TIMEOUT_MS = 5000;

export function createMarketFeed() {
  let snapshot = EMPTY;
  let latestBook: Book | undefined;
  let lastReceipt = 0;
  let stale = true;
  let depthSnapshotListener: ((book: Book) => void) | undefined;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    publish(next: Snapshot) {
      if (next === snapshot) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
    updateBook(book: Book | undefined, receivedAt: number, streamStale: boolean) {
      latestBook = book;
      lastReceipt = receivedAt;
      stale = streamStale;
    },
    readOrderBook(symbol: SymbolName) {
      return latestBook?.coin === symbol && !document.hidden && !stale && Date.now() - lastReceipt < BOOK_TIMEOUT_MS
        ? { book: latestBook, stale: false }
        : { book: undefined, stale: true };
    },
    setDepthSnapshotListener(listener?: (book: Book) => void) {
      depthSnapshotListener = listener;
    },
    applyDepthSnapshot(book: Book) {
      depthSnapshotListener?.(book);
    },
  };
}

export type MarketFeed = ReturnType<typeof createMarketFeed>;

export function useMarketSlice<T>(feed: MarketFeed, symbol: SymbolName | undefined, select: (value: Snapshot) => T): T {
  return useSyncExternalStore(feed.subscribe, () => {
    const snapshot = feed.getSnapshot();
    return select(snapshot.symbol === symbol ? snapshot : EMPTY);
  });
}

function mergeTrades(current: TapeTrade[], incoming: TapeTrade[]) {
  const byID = new Map<string, TapeTrade>();
  for (const batch of [current, incoming]) {
    for (const trade of batch) {
      const id = trade.time + '/' + trade.tid;
      if (!byID.has(id)) byID.set(id, trade);
    }
  }
  const next = [...byID.values()].sort((a, b) => b.time - a.time).slice(0, 50);
  return next.length === current.length && next.every((trade, index) => trade === current[index]) ? current : next;
}

function sameLevels(current: Book | undefined, next: Book) {
  return current?.levels.every((side, index) => {
    const levels = next.levels[index]!;
    return side.length === levels.length && side.every((level, i) => level.px === levels[i]!.px && level.sz === levels[i]!.sz);
  });
}

export function useDepthRecovery(feed: MarketFeed, symbol: SymbolName | undefined, needed: boolean) {
  useEffect(() => {
    if (!needed || !symbol) return;
    const url = '/v1/markets/' + encodeURIComponent(symbol) + '/book';
    return pollWhenVisible(async signal => {
      try {
        const response = await fetch(url, {
          headers: { 'X-DEX-Mode': 'mainnet' }, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        });
        if (!response.ok) return 3000;
        const book = await response.json() as Book;
        if (!signal.aborted && book.coin === symbol && book.time > 0 && book.levels?.length === 2 && book.levels.every(Array.isArray)) {
          feed.applyDepthSnapshot(book);
        }
        return 2200;
      } catch {
        return 3000;
      }
    });
  }, [feed, symbol, needed]);
}

export function useMarketFeed(mode: Mode, symbol: SymbolName | undefined, candles: CandleStream, feed: MarketFeed) {
  useEffect(() => {
    feed.updateBook(undefined, 0, true);
    feed.publish({ ...EMPTY, symbol });
    if (!symbol) return;
    const activeSymbol = symbol;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let streamStale = true;
    let recovered = false;
    let wasLive = false;
    let lastReceipt = 0;
    let book: Book | undefined;
    let displayBook: DisplayBook | undefined;
    let executionBook: Book | undefined;
    let context: MarketContext | undefined;
    let trades: TapeTrade[] = [];
    const bars = new Map<string, Candle>();

    function flush() {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      const old = feed.getSnapshot();
      const displayedBook = displayBook && (
        old.book?.liveDepth?.[0] !== displayBook.liveDepth?.[0] || old.book?.liveDepth?.[1] !== displayBook.liveDepth?.[1] ||
        old.book?.expectedDepth?.[0] !== displayBook.expectedDepth?.[0] || old.book?.expectedDepth?.[1] !== displayBook.expectedDepth?.[1] ||
        !sameLevels(old.book, displayBook)
      ) ? displayBook : old.book;
      const newestExecutionBook = executionBook && !sameLevels(old.executionBook, executionBook) ? executionBook : old.executionBook;
      const latestTrades = trades.length ? mergeTrades(old.trades, trades) : old.trades;
      trades = [];
      const stale = streamStale || !lastReceipt || Date.now() - lastReceipt >= BOOK_TIMEOUT_MS;
      if (!stale && recovered) {
        recovered = false;
        candles.publish({ symbol: activeSymbol, recovered: true });
      }
      if (!stale) wasLive = true;
      const latestContext = context ?? old.context;
      if (old.book !== displayedBook || old.executionBook !== newestExecutionBook || old.context !== latestContext || old.trades !== latestTrades || old.stale !== stale) {
        feed.publish({ symbol: activeSymbol, book: displayedBook, executionBook: newestExecutionBook, context: latestContext, trades: latestTrades, stale });
      }
      for (const candle of bars.values()) candles.publish({ symbol: activeSymbol, candle });
      bars.clear();
    }

    function schedule() {
      flushTimer ??= setTimeout(flush, PAINT_INTERVAL_MS);
    }

    function checkFreshness() {
      if (!lastReceipt || streamStale) return;
      const remaining = BOOK_TIMEOUT_MS - (Date.now() - lastReceipt);
      if (remaining > 0) watchdog = setTimeout(checkFreshness, remaining + 1);
      else {
        watchdog = undefined;
        flush();
      }
    }

    function connect() {
      if (document.hidden) return;
      const url = new URL('/v1/ws', location.href);
      url.searchParams.set('symbol', activeSymbol);
      url.searchParams.set('mode', mode);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const current = new WebSocket(url);
      socket = current;
      current.onmessage = event => {
        if (socket !== current || document.hidden) return;
        let frame: MarketFrame;
        try { frame = JSON.parse(event.data) as MarketFrame; } catch { return; }
        if (frame.symbol !== activeSymbol) return;
        switch (frame.type) {
          case 'status': {
            if (streamStale && !frame.data.stale && wasLive) recovered = true;
            streamStale = frame.data.stale;
            feed.updateBook(executionBook, lastReceipt, streamStale);
            clearTimeout(watchdog);
            watchdog = undefined;
            checkFreshness();
            flush();
            return;
          }
          case 'book':
          case 'fastBook': {
            const next = frame.data;
            if (frame.type === 'book' && (!book || next.time >= book.time)) book = next;
            const newest = !executionBook || next.time >= executionBook.time;
            if (newest) {
              // Prefer the full snapshot when both carry the same timestamp.
              if (next.time !== executionBook?.time || frame.type === 'book') executionBook = next;
              lastReceipt = Date.now();
              attempt = 0;
              feed.updateBook(executionBook, lastReceipt, streamStale);
              if (!streamStale) watchdog ??= setTimeout(checkFreshness, BOOK_TIMEOUT_MS + 1);
            }
            displayBook = bookForDisplay(book, executionBook);
            if (frame.type === 'fastBook' || (newest && !streamStale && feed.getSnapshot().stale)) {
              flush();
              return;
            }
            break;
          }
          case 'context': context = frame.data; break;
          case 'candle': {
            // Keep the closing bar as well as the new bar if an interval rolls over mid-batch.
            const id = (frame.data.i ?? '1m') + '/' + frame.data.t;
            const previous = bars.get(id);
            if (!previous || frame.data.n >= previous.n) bars.set(id, frame.data);
            break;
          }
          case 'trades': trades.push(...frame.data); break;
        }
        schedule();
      };
      current.onclose = () => {
        if (socket !== current) return;
        suspend();
        if (!document.hidden) retry = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 15_000) + Math.random() * 350);
      };
    }

    function suspend() {
      clearTimeout(retry);
      clearTimeout(flushTimer);
      clearTimeout(watchdog);
      flushTimer = watchdog = undefined;
      const current = socket;
      socket = undefined;
      current?.close();
      streamStale = true;
      lastReceipt = 0;
      book = undefined;
      displayBook = undefined;
      executionBook = undefined;
      context = undefined;
      trades = [];
      bars.clear();
      feed.updateBook(undefined, 0, true);
      const old = feed.getSnapshot();
      if (!old.stale) feed.publish({ ...old, stale: true });
    }

    function visibilityChanged() {
      if (document.hidden) suspend();
      else if (!socket) {
        clearTimeout(retry);
        attempt = 0;
        connect();
      }
    }

    if (mode === 'mainnet') feed.setDepthSnapshotListener(snapshot => {
      if (!socket || streamStale || document.hidden || snapshot.coin !== activeSymbol || (book && snapshot.time <= book.time)) return;
      book = snapshot;
      displayBook = bookForDisplay(book, executionBook);
      flush();
    });
    document.addEventListener('visibilitychange', visibilityChanged);
    visibilityChanged();
    return () => {
      feed.setDepthSnapshotListener();
      document.removeEventListener('visibilitychange', visibilityChanged);
      suspend();
    };
  }, [mode, symbol, candles, feed]);
}
