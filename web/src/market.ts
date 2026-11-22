import { useEffect, useState } from 'react';
import type { Market, Mode, SymbolName } from './types';

const names: Record<SymbolName, string> = {
  BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', DOGE: 'Dogecoin', AVAX: 'Avalanche', NEAR: 'NEAR Protocol',
  PUMP: 'Pump.fun', BNB: 'BNB', ADA: 'Cardano', SUI: 'Sui', AAVE: 'Aave',
};

export const marketName = (symbol: SymbolName) => names[symbol] ?? symbol;
export const marketBase = (market: Market) => market.dex ? market.symbol.slice(market.dex.length + 1) : market.symbol;
export const marketQuote = (market?: Market) => market?.quote ?? 'USDC';

export function priceDigits(value?: string) {
  return Math.max(2, value?.split('.')[1]?.replace(/0+$/, '').length ?? 0);
}

export function priceText(value?: string) {
  return numberText(value, priceDigits(value));
}

const numberFormats = new Map<number, Intl.NumberFormat>();
const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

export function numberText(value: number | string | undefined, digits = 2): string {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '—';
  let format = numberFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    numberFormats.set(digits, format);
  }
  return format.format(Number(value));
}

export function compactText(value?: string): string {
  if (!value || !Number.isFinite(Number(value))) return '—';
  return compactFormat.format(Number(value));
}

const timeFormat = new Intl.DateTimeFormat('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function timeText(time: number): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? '—' : timeFormat.format(date);
}

export function pollWhenVisible(task: (signal: AbortSignal) => Promise<number>) {
  let timer: ReturnType<typeof setTimeout>;
  let request: AbortController | undefined;
  let nextPoll = 0;

  async function refresh() {
    if (document.hidden || request) return;
    const current = new AbortController();
    request = current;
    const delay = await task(current.signal).catch(() => 5000);
    if (request !== current) return;
    request = undefined;
    nextPoll = Date.now() + delay;
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (document.hidden) {
      request?.abort();
      request = undefined;
      return;
    }
    const remaining = nextPoll - Date.now();
    if (remaining > 0) timer = setTimeout(refresh, remaining);
    else void refresh();
  }

  document.addEventListener('visibilitychange', schedule);
  schedule();
  return () => {
    document.removeEventListener('visibilitychange', schedule);
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };
}

export function useMarkets() {
  const [state, setState] = useState<{ mode: Mode; markets: Market[]; loading: boolean; confirmed: boolean }>(
    { mode: 'mainnet', markets: [], loading: true, confirmed: false });
  useEffect(() => {
    let lastCatalog: string | undefined;
    return pollWhenVisible(async signal => {
      try {
        const res = await fetch('/v1/markets', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
        if (!res.ok && res.status !== 503) throw new Error('Market API unavailable');
        const payload = await res.text();
        if (signal.aborted) return 3000;
        if (payload === lastCatalog) return 60_000;
        const body = JSON.parse(payload) as { mode: Mode; markets: Market[] };
        if ((body.mode !== 'mainnet' && body.mode !== 'testnet' && body.mode !== 'demo') || !Array.isArray(body.markets)) throw new Error('Invalid catalog');
        if (body.markets.length) {
          lastCatalog = payload;
          setState({ ...body, loading: false, confirmed: true });
          return 60_000;
        }
        if (lastCatalog === undefined) setState(old => !old.confirmed || old.mode !== body.mode ? { ...body, loading: false, confirmed: true } : old);
      } catch {
        if (!signal.aborted) setState(old => old.loading ? { ...old, loading: false } : old);
      }
      return 3000;
    });
  }, []);
  return state;
}
