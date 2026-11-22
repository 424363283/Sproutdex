import { useEffect, useState } from 'react';
import { WebSocketTransport } from '@nktkas/hyperliquid';
import {
  allMids, candleSnapshot, frontendOpenOrders, historicalOrders, l2Book, outcomeMeta, outcomeTemplates, recentTrades, settledOutcome, userFills,
  type CandleSnapshotResponse, type OutcomeMetaResponse, type OutcomeTemplatesResponse, type RecentTradesResponse, type SettledOutcomeResponse,
} from '@nktkas/hyperliquid/api/info';
import * as stream from '@nktkas/hyperliquid/api/subscription';
import type { ISubscription } from '@nktkas/hyperliquid';
import { mainnetInfo } from './hyperliquid';
import { pollWhenVisible } from './market';
import { parsePredictionCoin } from './prediction-market';
import type { Address, Book, LiveMode } from './types';

export function usePredictionFeed() {
  const [transport, setTransport] = useState<WebSocketTransport>();
  const [meta, setMeta] = useState<OutcomeMetaResponse>();
  const [templates, setTemplates] = useState<OutcomeTemplatesResponse>([]);
  const [mids, setMids] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const connection = new WebSocketTransport({ isTestnet: false, timeout: 7000 });
    setTransport(connection);
    const config = { transport: connection };
    const controller = new AbortController();
    const refresh = () => setRevision(value => value + 1);
    connection.socket.addEventListener('open', refresh);
    void stream.outcomeMetaUpdates(config, refresh, { signal: controller.signal }).catch(() => {});
    void stream.allMids(config, data => setMids(data.mids), { signal: controller.signal }).catch(() => {});
    return () => {
      controller.abort();
      connection.socket.removeEventListener('open', refresh);
      connection.close();
    };
  }, []);

  useEffect(() => pollWhenVisible(async signal => {
    try {
      const value = await outcomeMeta(mainnetInfo, signal);
      if (!signal.aborted) {
        setMeta(value);
        setFailed(false);
      }
      return 30_000;
    } catch {
      if (!signal.aborted) setFailed(true);
      return 10_000;
    }
  }), [revision]);

  useEffect(() => pollWhenVisible(async signal => {
    const [metadata, prices] = await Promise.allSettled([outcomeTemplates(mainnetInfo, signal), allMids(mainnetInfo, {}, signal)]);
    if (!signal.aborted) {
      if (metadata.status === 'fulfilled') setTemplates(metadata.value);
      if (prices.status === 'fulfilled') setMids(prices.value);
    }
    return metadata.status === 'fulfilled' && prices.status === 'fulfilled' ? 60_000 : 15_000;
  }), []);

  return { transport, meta, templates, mids, failed, refresh: () => setRevision(value => value + 1) };
}

type Quote = {
  coin?: string;
  book: Book | null;
  trades: RecentTradesResponse;
  candles: CandleSnapshotResponse;
  failed?: boolean;
};
const emptyQuote: Quote = { book: null, trades: [], candles: [] };

function mergeTrades(old: RecentTradesResponse, add: RecentTradesResponse) {
  return [...new Map([...old, ...add].map(trade => [trade.tid, trade])).values()]
    .sort((a, b) => b.time - a.time || b.tid - a.tid).slice(0, 24);
}

export function usePredictionQuote(transport: WebSocketTransport | undefined, coin: string | undefined) {
  const [state, setState] = useState<Quote>(emptyQuote);
  useEffect(() => {
    if (!coin) return;
    const selected = coin;
    const controller = new AbortController();
    const subscriptions: ISubscription[] = [];
    let ready = false;
    let stop: (() => void) | undefined;
    function update(edit: (previous: Quote) => Quote) {
      if (!controller.signal.aborted) setState(old => edit(old.coin === selected ? old : { ...emptyQuote, coin: selected }));
    }
    function bookSnapshot(book: Book | null) {
      update(old => ({ ...old, book: book && old.book && old.book.time > book.time ? old.book : book, failed: false }));
    }
    function readPrices() {
      if (controller.signal.aborted) return;
      stop?.();
      stop = pollWhenVisible(async signal => {
        const [book, trades, candles] = await Promise.allSettled([
          l2Book(mainnetInfo, { coin: selected }, signal), recentTrades(mainnetInfo, { coin: selected }, signal),
          candleSnapshot(mainnetInfo, { coin: selected, interval: '15m', startTime: Date.now() - 86_400_000, endTime: Date.now() }, signal),
        ]);
        if (signal.aborted) return 15_000;
        if (book.status === 'fulfilled') bookSnapshot(book.value);
        else update(old => ({ ...old, failed: true }));
        if (trades.status === 'fulfilled') update(old => ({ ...old, trades: mergeTrades(old.trades, trades.value) }));
        if (candles.status === 'fulfilled') update(old => ({ ...old, candles: candles.value }));
        return ready ? 45_000 : 8_000;
      });
    }
    function onClose() {
      ready = false;
      update(old => ({ ...old, book: null }));
      readPrices();
    }
    if (transport) {
      const config = { transport };
      const options = { signal: controller.signal, onError: onClose };
      const requests = [
        stream.l2Book(config, { coin: selected }, book => {
          ready = true;
          bookSnapshot(book);
        }, options),
        stream.trades(config, { coin: selected }, trades => update(old => ({ ...old, trades: mergeTrades(old.trades, trades) })), options),
      ];
      for (const request of requests) void request.then(subscription => {
        if (controller.signal.aborted) void subscription.unsubscribe().catch(() => {});
        else subscriptions.push(subscription);
      }).catch(() => {});
      transport.socket.addEventListener('open', readPrices);
      transport.socket.addEventListener('close', onClose);
    }
    readPrices();
    return () => {
      controller.abort();
      stop?.();
      transport?.socket.removeEventListener('open', readPrices);
      transport?.socket.removeEventListener('close', onClose);
      for (const subscription of subscriptions) void subscription.unsubscribe().catch(() => {});
    };
  }, [transport, coin]);
  return state.coin === coin ? state : emptyQuote;
}

export function usePredictionSettlement(outcome: number | undefined) {
  const [state, setState] = useState<{ id: number; data?: SettledOutcomeResponse; failed?: boolean }>();
  useEffect(() => {
    if (outcome === undefined) return;
    const id = outcome;
    return pollWhenVisible(async signal => {
      try {
        const data = await settledOutcome(mainnetInfo, { outcome: id }, signal);
        if (!signal.aborted) setState({ id, data });
        return data ? 300_000 : 20_000;
      } catch {
        if (!signal.aborted) setState({ id, failed: true });
        return 15_000;
      }
    });
  }, [outcome]);
  return state?.id === outcome ? state : undefined;
}

export async function readPredictionOrders(_mode: LiveMode, user: Address, signal: AbortSignal) {
  // The main DEX also returns spot and outcome orders.
  return (await frontendOpenOrders(mainnetInfo, { user }, signal)).filter(item => parsePredictionCoin(item.coin));
}

export async function readPredictionHistory(_mode: LiveMode, user: Address, signal: AbortSignal) {
  return (await historicalOrders(mainnetInfo, { user }, signal)).filter(item => parsePredictionCoin(item.order.coin));
}

export async function readPredictionFills(_mode: LiveMode, user: Address, signal: AbortSignal) {
  return (await userFills(mainnetInfo, { user }, signal)).filter(item => parsePredictionCoin(item.coin));
}
