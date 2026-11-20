export const fundingIntervals = { '1h': 1, '8h': 8, '1d': 24 } as const;
export type FundingInterval = keyof typeof fundingIntervals;
export type FundingSample = { time: number; fundingRate: string };
export type FundingPoint = { time: number; rate: number; cumulative: number };

const hour = 3_600_000;
const shanghaiOffset = 8 * hour;

export function fundingSeries(samples: FundingSample[], interval: FundingInterval): FundingPoint[] {
  const hours = new Map<number, number>();
  for (const sample of samples) {
    const rate = Number(sample?.fundingRate) * 100;
    if (Number.isSafeInteger(sample?.time) && sample.time > 0 && typeof sample.fundingRate === 'string' &&
      sample.fundingRate.trim() !== '' && Number.isFinite(rate)) hours.set(sample.time, rate);
  }
  const span = fundingIntervals[interval] * hour;
  const points: FundingPoint[] = [];
  let cumulative = 0;
  for (const [time, rate] of [...hours].sort(([a], [b]) => a - b)) {
    const bucket = Math.floor((time + shanghaiOffset) / span) * span - shanghaiOffset;
    cumulative += rate;
    const last = points.at(-1);
    if (last?.time === bucket) {
      last.rate += rate;
      last.cumulative = cumulative;
    } else {
      points.push({ time: bucket, rate, cumulative });
    }
  }
  return points;
}
