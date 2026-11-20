import { describe, expect, it } from 'vitest';
import { fundingSeries } from './funding-series';

describe('funding history', () => {
  it('groups actual settlements in Shanghai time, deduplicates and preserves the cumulative sum', () => {
    const midnight = Date.UTC(2026, 10, 20, 16);
    const hour = 3_600_000;
    const samples = [
      { time: midnight + 100, fundingRate: '0.0002' },
      { time: midnight - hour + 100, fundingRate: '0.0001' },
      { time: midnight + hour + 100, fundingRate: '-0.0001' },
      { time: midnight + 100, fundingRate: '0.0002' },
      { time: midnight + 8 * hour + 100, fundingRate: '0.0003' },
    ];
    const hourly = fundingSeries(samples, '1h');
    expect(hourly).toHaveLength(4);
    expect(hourly[2]!.rate).toBeCloseTo(-0.01);
    const eight = fundingSeries(samples, '8h');
    expect(eight.map(point => point.time)).toEqual([midnight - 8 * hour, midnight, midnight + 8 * hour]);
    expect(eight[1]!.rate).toBeCloseTo(0.01);
    const daily = fundingSeries(samples, '1d');
    expect(daily.map(point => point.time)).toEqual([midnight - 24 * hour, midnight]);
    expect(daily[1]!.rate).toBeCloseTo(0.04);
    expect(daily[1]!.cumulative).toBeCloseTo(0.05);
  });
});
