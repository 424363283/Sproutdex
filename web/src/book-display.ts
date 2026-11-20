import type { Book, Level } from './types';

export type DisplayBook = Book & { liveDepth?: [number, number]; expectedDepth?: [number, number] };

const FAST_DEPTH = 5;
const FULL_DEPTH = 20;
const MAX_DEEP_LEVEL_AGE_MS = 30_000;

function includeDeeperLevels(near: Level[], full: Level[], bids: boolean) {
  const boundary = near[FAST_DEPTH - 1];
  if (!boundary) return near;

  const price = Number(boundary.px);
  const tail = full.filter(level => bids ? Number(level.px) < price : Number(level.px) > price);
  return [...near, ...tail.slice(0, FULL_DEPTH - near.length)];
}

export function bookForDisplay(full: Book | undefined, latest: Book | undefined): DisplayBook | undefined {
  if (!latest || (full && latest.time <= full.time)) return full;

  const [nearBids, nearAsks] = latest.levels;
  const usableFull = full && latest.time - full.time <= MAX_DEEP_LEVEL_AGE_MS ? full : undefined;
  const expected = (near: Level[], previous?: Level[]) => near.length === FAST_DEPTH ? previous?.length ?? FULL_DEPTH : near.length;
  return {
    ...latest,
    levels: usableFull
      ? [includeDeeperLevels(nearBids, usableFull.levels[0], true), includeDeeperLevels(nearAsks, usableFull.levels[1], false)]
      : latest.levels,
    liveDepth: [nearBids.length, nearAsks.length],
    expectedDepth: [expected(nearBids, full?.levels[0]), expected(nearAsks, full?.levels[1])],
  };
}

export function bookHasGap(book: DisplayBook | undefined, visibleRows: number, side?: 0 | 1) {
  return book?.expectedDepth?.some((depth, index) =>
    (side === undefined || index === side) && book.levels[index]!.length < Math.min(depth, visibleRows)) ?? false;
}
