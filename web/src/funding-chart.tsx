import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button, Segmented } from 'antd';
import { ChartNoAxesCombined, CircleAlert } from 'lucide-react';
import { EmptyState } from './empty-state';
import { fundingIntervals, fundingSeries, type FundingInterval, type FundingPoint, type FundingSample } from './funding-series';
import type { Mode } from './types';

const periods: { label: string; value: FundingInterval }[] = [
  { label: '1h', value: '1h' }, { label: '8h', value: '8h' }, { label: '1日', value: '1d' },
];
const precision = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 5 });
const percent = (value: number) => precision.format(Math.abs(value) < 0.000005 ? 0 : value) + '%';
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' });
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export default function FundingChart({ symbol, mode }: { symbol?: string; mode: Mode }) {
  const [interval, setInterval] = useState<FundingInterval>('8h');
  const [attempt, retry] = useState(0);
  const [history, setHistory] = useState<{ samples: FundingSample[] } | { error: true }>();
  useEffect(() => {
    if (!symbol || mode === 'demo') return;
    const controller = new AbortController();
    setHistory(undefined);
    void fetch('/v1/markets/' + encodeURIComponent(symbol) + '/funding-history', {
      headers: { 'X-DEX-Mode': mode }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
    }).then(async response => {
      if (!response.ok) throw new Error('资金费历史暂不可用');
      const samples = await response.json();
      if (!Array.isArray(samples)) throw new Error('资金费历史响应无效');
      if (!controller.signal.aborted) setHistory({ samples });
    }).catch(() => {
      if (!controller.signal.aborted) setHistory({ error: true });
    });
    return () => controller.abort();
  }, [symbol, mode, attempt]);

  const samples = history && 'samples' in history ? history.samples : undefined;
  const points = useMemo(() => samples ? fundingSeries(samples, interval) : [], [samples, interval]);
  const loading = Boolean(symbol && mode !== 'demo' && !history);
  return <div className="funding-chart">
    <div className="funding-chart-toolbar">
      <span>近 30 天 <small>UTC+8</small></span>
      <Segmented className="funding-interval" aria-label="资金费统计周期" value={interval}
        options={periods} onChange={setInterval} disabled={mode === 'demo' || !symbol} />
    </div>
    {points.length ? <>
      <div className="funding-chart-legend">
        <span><i className="funding-rate-key" />资金费率</span>
        <span><i className="funding-total-key" />累计资金费率</span>
      </div>
      <FundingPlot key={interval} points={points} interval={interval} />
    </> : loading ? <EmptyState variant="chart" title="正在加载资金费历史" loading />
      : history && 'error' in history ? <EmptyState variant="chart" icon={CircleAlert} title="暂时无法加载资金费历史"
        action={<Button onClick={() => retry(value => value + 1)}>重试</Button>} />
        : <EmptyState variant="chart" icon={ChartNoAxesCombined}
          title={mode === 'demo' ? '模拟模式暂无资金费历史' : !symbol ? '等待市场数据' : '近 30 天暂无资金费记录'} />}
  </div>;
}

function scale(points: FundingPoint[], key: 'rate' | 'cumulative') {
  const values = points.map(point => point[key]);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const guess = (high - low || 0.0001) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(guess));
  const step = ([1, 2, 2.5, 5, 10].find(n => n * magnitude >= guess) ?? 10) * magnitude;
  const first = Math.floor(low / step);
  const last = Math.max(first + 1, Math.ceil(high / step));
  return {
    min: first * step, max: last * step,
    ticks: Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step),
  };
}

function FundingPlot({ points, interval }: { points: FundingPoint[]; interval: FundingInterval }) {
  const host = useRef<HTMLDivElement>(null);
  const id = useId();
  const [size, setSize] = useState({ width: 560, height: 280 });
  const [cursor, setCursor] = useState<number>();
  useEffect(() => {
    if (!host.current) return;
    const element = host.current;
    function measure() {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setSize(old => width === old.width && height === old.height ? old : { width, height });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { width, height } = size;
  const periodMS = fundingIntervals[interval] * 3_600_000;
  const plot = useMemo(() => {
    const rate = scale(points, 'rate');
    const cumulative = scale(points, 'cumulative');
    const left = Math.max(44, Math.max(...rate.ticks.map(value => percent(value).length)) * 6 + 9);
    const right = width - Math.max(44, Math.max(...cumulative.ticks.map(value => percent(value).length)) * 6 + 9);
    const top = 12;
    const bottom = Math.max(top + 20, height - 26);
    const plotWidth = Math.max(1, right - left);
    const plotHeight = bottom - top;
    const first = points[0]!.time;
    const range = points.at(-1)!.time - first;
    const x = (time: number) => left + (range ? (time - first) / range : 0.5) * plotWidth;
    const rateY = (value: number) => top + (rate.max - value) / (rate.max - rate.min) * plotHeight;
    const aboveZero = rate.max / (rate.max - rate.min);
    const totalRange = Math.max(
      aboveZero > 0 ? cumulative.max / aboveZero : 0,
      aboveZero < 1 ? -cumulative.min / (1 - aboveZero) : 0,
    );
    const totalY = (value: number) => rateY(0) - value / totalRange * plotHeight;
    const ratePath = points.map((point, i) => (i && point.time - points[i - 1]!.time <= periodMS ? 'L' : 'M') +
      x(point.time).toFixed(2) + ',' + rateY(point.rate).toFixed(2)).join(' ');
    const totalPath = points.map((point, i) => (i ? 'L' : 'M') + x(point.time).toFixed(2) + ',' +
      totalY(point.cumulative).toFixed(2)).join(' ');
    const count = range ? Math.min(7, Math.max(2, Math.floor(plotWidth / 110) + 1)) : 1;
    const ticks = Array.from({ length: count }, (_, i) => first + (count === 1 ? 0 : i * range / (count - 1)));
    return { rate, cumulative, left, right, top, bottom, plotWidth, first, range, x, rateY, totalY, ratePath, totalPath, ticks };
  }, [points, periodMS, width, height]);

  function hover(event: PointerEvent<HTMLDivElement>) {
    const fraction = (event.clientX - event.currentTarget.getBoundingClientRect().left - plot.left) / plot.plotWidth;
    const target = plot.first + fraction * plot.range;
    let low = 0, high = points.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (target > (points[middle]!.time + points[middle + 1]!.time) / 2) low = middle + 1;
      else high = middle;
    }
    setCursor(low);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const last = points.length - 1;
    const index = cursor ?? last;
    if (event.key === 'ArrowLeft') setCursor(Math.max(0, index - 1));
    else if (event.key === 'ArrowRight') setCursor(Math.min(last, index + 1));
    else if (event.key === 'Home') setCursor(0);
    else if (event.key === 'End') setCursor(last);
    else if (event.key === 'Escape') setCursor(undefined);
    else return;
    event.preventDefault();
  }

  const point = cursor === undefined ? undefined : points[cursor];
  const axisTime = plot.range < 86_400_000 ? time : date;
  const zeroY = plot.rateY(0);
  const zeroStop = (zeroY - plot.top) / (plot.bottom - plot.top);
  return <div className="funding-plot" ref={host} tabIndex={0} aria-label="资金费图，使用左右方向键查看数据"
    onPointerMove={hover} onPointerLeave={() => setCursor(undefined)} onKeyDown={navigate} onBlur={() => setCursor(undefined)}>
    <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <defs><linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={plot.top} y2={plot.bottom}>
        <stop offset={zeroStop} stopColor="var(--positive)" /><stop offset={zeroStop} stopColor="var(--negative)" />
      </linearGradient></defs>
      {plot.rate.ticks.map(value => {
        const y = plot.rateY(value);
        return <g key={value}>
          <line className={value === 0 ? 'funding-zero' : 'funding-grid'} x1={plot.left} x2={plot.right} y1={y} y2={y} />
          <text x={plot.left - 7} y={y} textAnchor="end" dominantBaseline="middle">{percent(value)}</text>
        </g>;
      })}
      {plot.cumulative.ticks.map(value => <text key={value} x={plot.right + 7} y={plot.totalY(value)} dominantBaseline="middle">{percent(value)}</text>)}
      {plot.ticks.map(stamp => <text key={stamp} x={plot.x(stamp)} y={height - 7} textAnchor="middle">{axisTime.format(stamp)}</text>)}
      <path className="funding-rate-line" d={plot.ratePath} stroke={`url(#${id})`} />
      <path className="funding-total-line" d={plot.totalPath} />
      {points.length === 1 && <>
        <circle cx={plot.x(points[0]!.time)} cy={plot.rateY(points[0]!.rate)} r="3" fill={points[0]!.rate < 0 ? 'var(--negative)' : 'var(--positive)'} />
        <circle cx={plot.x(points[0]!.time)} cy={plot.totalY(points[0]!.cumulative)} r="2" fill="var(--soft)" />
      </>}
      {point && <g>
        <line className="funding-crosshair" x1={plot.x(point.time)} x2={plot.x(point.time)} y1={plot.top} y2={plot.bottom} />
        <circle cx={plot.x(point.time)} cy={plot.rateY(point.rate)} r="3" fill={point.rate < 0 ? 'var(--negative)' : 'var(--positive)'} />
        <circle cx={plot.x(point.time)} cy={plot.totalY(point.cumulative)} r="3" fill="var(--soft)" />
      </g>}
    </svg>
    {point && <div className="funding-tooltip" style={{ left: Math.max(4, Math.min(width - 158, plot.x(point.time) + 10)) }} aria-live="polite">
      <time dateTime={new Date(point.time).toISOString()}>{time.format(point.time)}</time>
      <dl>
        <div><dt>资金费率</dt><dd className={point.rate < 0 ? 'negative' : 'positive'}>{percent(point.rate)}</dd></div>
        <div><dt>累计费率</dt><dd>{percent(point.cumulative)}</dd></div>
      </dl>
    </div>}
  </div>;
}
