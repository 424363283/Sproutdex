import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { bookPrecisions, groupDemoLevels } from './book-aggregation';

describe('order book aggregation', () => {
  it('displays price intervals for both BTC and markets with smaller ticks', () => {
    expect(bookPrecisions('63123', 5).map(option => option.label)).toEqual(['1', '2', '5', '10', '100', '1,000']);
    expect(bookPrecisions('0.058412', 0).map(option => option.label)).toEqual(['0.000001', '0.000002', '0.000005', '0.00001', '0.0001', '0.001']);
    expect(bookPrecisions('0.05841', 1).map(option => option.label)).toEqual(['0.00001', '0.0001', '0.001']);
  });

  it('groups demo bids down and asks up without losing size or order count', () => {
    const levels = [
      { px: '1.234', sz: '0.1', n: 1 },
      { px: '1.236', sz: '0.2', n: 2 },
    ];
    expect(groupDemoLevels(levels, new Decimal('0.01'), false)).toEqual([{ px: '1.23', sz: '0.3', n: 3 }]);
    expect(groupDemoLevels(levels, new Decimal('0.01'), true)).toEqual([{ px: '1.24', sz: '0.3', n: 3 }]);
  });
});
