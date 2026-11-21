import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Spin, Tag } from 'antd';
import { ChartNoAxesCombined } from 'lucide-react';
import { errorText, readEventPlatformPnL, type EventPlatformPnL } from './api';
import { OpsEmptyState } from './empty-state';

const axisNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 6 });

function resultTone(value: string) {
  return value === '0' ? undefined : value.startsWith('-') ? 'loss' : 'win';
}

export function NetAmount({ value }: { value: string }) {
  const tone = resultTone(value);
  return <span className="amount" data-result={tone}>{tone === 'win' ? '+' : ''}{value}</span>;
}

export function EventPlatformChart({ revision }: { revision: number }) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ data?: EventPlatformPnL; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void readEventPlatformPnL(controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [revision, retry]);

  const data = result?.data;
  const tone = data && resultTone(data.net);
  return <section className="data-card event-platform" aria-label="平台盈亏">
    <div className="event-platform-heading">
      <div>
        <h2>平台累计净盈亏</h2>
        <p>全部已结算订单 · 模拟 USDC</p>
      </div>
      {data && <div className="event-platform-balance">
        <strong><NetAmount value={data.net} /></strong>
        {data.settledOrders > 0 && <Tag color={tone === 'win' ? 'success' : tone === 'loss' ? 'error' : 'default'}>
          {tone === 'win' ? '盈利' : tone === 'loss' ? '亏损' : '持平'}
        </Tag>}
      </div>}
    </div>
    {!result && <div className="event-platform-loading" role="status"><Spin size="small" /> 正在读取平台盈亏</div>}
    {result?.error && <Alert className="list-error" type="error" title={result.error} showIcon
      action={<Button size="small" onClick={() => { setResult(undefined); setRetry(value => value + 1); }}>重试</Button>} />}
    {data && (data.settledOrders ? <PnLPlot days={data.days} /> :
      <OpsEmptyState compact icon={ChartNoAxesCombined} title="暂无已结算订单" />)}
  </section>;
}

function PnLPlot({ days }: { days: EventPlatformPnL['days'] }) {
  const host = useRef<HTMLDivElement>(null);
  const gradient = useId();
  const [size, setSize] = useState({ width: 560, height: 180 });
  const [cursor, setCursor] = useState<number>();
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width > 0 && height > 0) setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const last = days.length - 1;
  const selected = Math.min(cursor ?? last, last);
  const point = days[selected];
  if (!point) return null;
  const { width, height } = size;
  const values = days.map(day => Number(day.cumulative));
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const padding = (max - min || 1) * 0.1;
  const ticks = [...new Set([min, 0, max])];
  const left = Math.max(...ticks.map(value => axisNumber.format(value).length)) * 8 + 10;
  const right = Math.max(left + 1, width - 26);
  const top = 8;
  const bottom = height - 24;
  const x = (i: number) => left + i / Math.max(1, last) * (right - left);
  const y = (value: number) => top + (max + padding - value) / (max - min + 2 * padding) * (bottom - top);
  const zero = y(0);
  const split = (zero - top) / (bottom - top);
  const path = values.map((value, i) => `${i ? 'L' : 'M'}${x(i)},${y(value)}`).join(' ');
  const dateTicks = width < 420 ? [0, last] : [0, Math.round(last / 3), Math.round(last * 2 / 3), last];

  return <div className="event-platform-chart">
    <div className="event-platform-legend">
      <span>近 30 天累计走势</span>
      <output><time dateTime={point.date}>{point.date}</time><span>累计 <NetAmount value={point.cumulative} /></span>
        <span>当日 <NetAmount value={point.net} /></span></output>
    </div>
    <div className="event-platform-plot" ref={host} tabIndex={0} aria-label="平台累计盈亏走势图，使用左右方向键查看每日数据"
      onPointerMove={event => {
        const fraction = (event.clientX - event.currentTarget.getBoundingClientRect().left - left) / (right - left);
        setCursor(Math.min(last, Math.max(0, Math.round(fraction * last))));
      }} onPointerLeave={() => setCursor(undefined)} onBlur={() => setCursor(undefined)} onKeyDown={event => {
        if (event.key === 'ArrowLeft') setCursor(Math.max(0, selected - 1));
        else if (event.key === 'ArrowRight') setCursor(Math.min(last, selected + 1));
        else if (event.key === 'Home') setCursor(0);
        else if (event.key === 'End') setCursor(last);
        else return;
        event.preventDefault();
      }}>
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <defs><linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
          <stop offset={split} stopColor="var(--accent)" /><stop offset={split} stopColor="var(--platform-loss)" />
        </linearGradient></defs>
        {ticks.map(value => <g key={value}>
          <line className={value === 0 ? 'event-platform-zero' : 'event-platform-guide'} x1={left} x2={right} y1={y(value)} y2={y(value)} />
          <text x={left - 6} y={y(value)} textAnchor="end" dominantBaseline="middle">{axisNumber.format(value)}</text>
        </g>)}
        {dateTicks.map(i => <text key={i} x={x(i)} y={height - 5} textAnchor="middle">{days[i]?.date.slice(5)}</text>)}
        <path d={`${path} L${x(last)},${zero} L${left},${zero} Z`} fill={`url(#${gradient})`} opacity="0.12" />
        <path d={path} fill="none" stroke={`url(#${gradient})`} strokeWidth="2" strokeLinejoin="round" />
        {cursor !== undefined && <line className="event-platform-zero" x1={x(selected)} x2={x(selected)} y1={top} y2={bottom} />}
        <circle cx={x(selected)} cy={y(Number(point.cumulative))} r="3.5"
          fill={resultTone(point.cumulative) === 'loss' ? 'var(--platform-loss)' : 'var(--accent)'} />
      </svg>
    </div>
  </div>;
}
