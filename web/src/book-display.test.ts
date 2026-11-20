import { describe, expect, it } from 'vitest';
import { bookForDisplay, bookHasGap } from './book-display';
import type { Book } from './types';

function snapshot(time: number, bids: number[], asks: number[], size = '1'): Book {
  return { coin: 'BTC', time, levels: [
    bids.map(px => ({ px: String(px), sz: size, n: 1 })),
    asks.map(px => ({ px: String(px), sz: size, n: 1 })),
  ] };
}

describe('displayed order book', () => {
  it('replaces the inside levels and keeps only deeper prices beyond the fresh boundary', () => {
    const full = snapshot(1000, [100, 99, 98, 97, 96, 95], [101, 102, 103, 104, 107, 108, 109]);
    const fast = snapshot(1500, [102, 101, 100, 99, 98], [103, 104, 105, 106, 107], '2');
    const view = bookForDisplay(full, fast)!;
    expect(view.liveDepth).toEqual([5, 5]);
    expect(view.levels[0]).toEqual([...fast.levels[0], ...full.levels[0].slice(3)]);
    expect(view.levels[1]).toEqual([...fast.levels[1], ...full.levels[1].slice(5)]);
  });

  it('uses the complete snapshot when it is at least as recent as the near levels', () => {
    const full = snapshot(1500, [100, 99], [101, 102]);
    expect(bookForDisplay(full, snapshot(1500, [100], [101]))).toBe(full);
    expect(bookForDisplay(full, snapshot(1400, [99], [102]))).toBe(full);
  });

  it('drops aged deeper levels and never fills a sparse side from an earlier snapshot', () => {
    const full = snapshot(1000, [100, 99, 98, 97, 96, 95], [101, 102, 103, 104, 105, 106]);
    const sparse = snapshot(1500, [100], []);
    expect(bookForDisplay(full, sparse)?.levels).toEqual(sparse.levels);
    const fast = snapshot(31001, [100, 99, 98, 97, 96], [101, 102, 103, 104, 105]);
    expect(bookForDisplay(full, fast)?.levels).toEqual(fast.levels);
    expect(bookHasGap(bookForDisplay(full, fast), 10)).toBe(true);
  });

  it('asks to restore depth only on a visible side with discarded levels', () => {
    const full = snapshot(1000, [100, 99, 98, 97, 96, 95], [101, 102, 103, 104, 105, 106]);
    const fast = snapshot(1500, [94, 93, 92, 91, 90], [95, 96, 97, 98, 99]);
    const book = bookForDisplay(full, fast);
    expect(bookHasGap(book, 10, 0)).toBe(true);
    expect(bookHasGap(book, 10, 1)).toBe(false);
    expect(bookHasGap(book, 5)).toBe(false);
    expect(bookHasGap(bookForDisplay(full, snapshot(1600, [94, 93], [96])), 10)).toBe(false);
    expect(bookHasGap(bookForDisplay(undefined, fast), 10)).toBe(true);
  });
});
