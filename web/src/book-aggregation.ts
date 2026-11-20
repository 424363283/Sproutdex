import { useEffect, useState } from 'react';
import Decimal from 'decimal.js';
import { numberText, pollWhenVisible } from './market';
import type { Book, Level, Mode, SymbolName } from './types';

const precisions = [
  { id: '5', figures: 5, mantissa: 1 }, { id: '5-2', figures: 5, mantissa: 2 },
  { id: '5-5', figures: 5, mantissa: 5 }, { id: '4', figures: 4, mantissa: 1 },
  { id: '3', figures: 3, mantissa: 1 }, { id: '2', figures: 2, mantissa: 1 },
];

export function bookPrecisions(price: string | undefined, sizeDecimals: number) {
  if (!price || !Number.isFinite(Number(price)) || Number(price) <= 0) return [];
  const exponent = new Decimal(price).e;
  const minExponent = Math.min(0, sizeDecimals - 6);
  const tick = Decimal.pow(10, Math.max(minExponent, Math.min(0, exponent - 4)));
  const options = [{ id: 'raw', step: tick }];
  for (const precision of precisions) {
    const step = Decimal.pow(10, exponent - precision.figures + 1).mul(precision.mantissa);
    if (step.lte(tick)) continue;
    options.push({ id: precision.id, step });
  }
  return options.map(option => ({
    step: option.step, value: option.id, label: numberText(option.step.toFixed(), option.step.dp()),
  }));
}

// Demo mode owns its complete synthetic book, so it can group prices locally.
export function groupDemoLevels(levels: Level[], step: Decimal, ask: boolean): Level[] {
  const buckets = new Map<string, { size: Decimal; count: number }>();
  for (const level of levels) {
    const price = new Decimal(level.px).div(step);
    const px = (ask ? price.ceil() : price.floor()).mul(step).toFixed();
    const bucket = buckets.get(px);
    buckets.set(px, { size: (bucket?.size ?? new Decimal(0)).plus(level.sz), count: (bucket?.count ?? 0) + level.n });
  }
  return [...buckets].map(([px, bucket]) => ({ px, sz: bucket.size.toFixed(), n: bucket.count }));
}

export function useLiveGroupedBook(mode: Mode, symbol: SymbolName | undefined, precisionId: string | undefined) {
  const [result, setResult] = useState<{ key: string; book?: Book; failed?: boolean }>();
  const key = mode !== 'demo' && symbol && precisionId ? mode + '/' + symbol + '/' + precisionId : undefined;
  useEffect(() => {
    setResult(undefined);
    const precision = precisions.find(item => item.id === precisionId);
    if (!symbol || !key || !precision) return;
    const query = new URLSearchParams({ nSigFigs: String(precision.figures) });
    if (precision.mantissa !== 1) query.set('mantissa', String(precision.mantissa));
    const url = '/v1/markets/' + encodeURIComponent(symbol) + '/book?' + query;
    return pollWhenVisible(async signal => {
      try {
        const response = await fetch(url, {
          headers: { 'X-DEX-Mode': mode }, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        });
        if (!response.ok) throw new Error('Order book unavailable');
        const book = await response.json() as Book;
        if (book.coin !== symbol || !book.levels?.every(Array.isArray) || book.levels.length !== 2) {
          throw new Error('Invalid order book');
        }
        if (!signal.aborted) setResult(old => old?.key === key && old.book?.time === book.time ? old : { key, book });
        return 5000;
      } catch {
        if (!signal.aborted) setResult(old => old?.key === key && old.failed ? old : { key, failed: true });
        return 5500;
      }
    });
  }, [mode, symbol, precisionId, key]);
  return key && result?.key === key ? result : undefined;
}
