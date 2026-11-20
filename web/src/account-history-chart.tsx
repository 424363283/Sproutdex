import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChartNoAxesCombined } from 'lucide-react';
import { EmptyState } from './empty-state';
import { numberText } from './market';

const axisNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const day = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const left = 7;
const labelOffset = 8;

export function AccountHistoryChart({ series, label }: { series: [number, string][]; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const repaint = useRef<() => void>(undefined);
  const axisEndRef = useRef(0);
  const [cursor, setCursor] = useState<number>();
  const points = useMemo(() => series.map(([time, value]) => ({ time, value: Number(value) }))
    .filter(point => Number.isFinite(point.time) && Number.isFinite(point.value)), [series]);
  const range = useMemo(() => {
    let low = points[0]?.value ?? 0;
    let high = low;
    for (const { value } of points) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    const padding = (high - low || Math.max(Math.abs(high) * .02, 1)) * .18;
    return { low: low - padding, high: high + padding };
  }, [points]);
  const valueLabels = useMemo(() => {
    const step = (range.high - range.low) / 3;
    const ticks = [range.high, range.high - step, range.low + step, range.low];
    const compact = ticks.map(value => axisNumber.format(value));
    if (new Set(compact).size === ticks.length) return compact;
    const decimals = Math.max(0, Math.min(8, Math.ceil(-Math.log10(step))));
    return ticks.map(value => numberText(value, decimals));
  }, [range]);
  const focus = cursor === undefined ? undefined : points[cursor];
  const hasSeries = points.length >= 2;

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element || points.length < 2) return;
    const ctx = element.getContext('2d');
    if (!ctx) return;

    const paint = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width <= 95 || height < 40) return;
      const density = Math.min(window.devicePixelRatio || 1, 2);
      const pixelsWide = Math.round(width * density);
      const pixelsHigh = Math.round(height * density);
      if (element.width !== pixelsWide || element.height !== pixelsHigh) {
        element.width = pixelsWide;
        element.height = pixelsHigh;
      }
      ctx.setTransform(density, 0, 0, density, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const top = 22;
      const bottom = height - 22;
      const style = getComputedStyle(element);
      ctx.font = '11px ' + style.fontFamily;
      const labelWidth = Math.max(...valueLabels.map(label => ctx.measureText(label).width));
      const axisEnd = width - Math.ceil(labelWidth) - labelOffset - 4;
      axisEndRef.current = axisEnd;
      const firstTime = points[0]!.time;
      const elapsed = (points.at(-1)!.time - firstTime) || 1;
      const x = (time: number) => left + (axisEnd - left) * (time - firstTime) / elapsed;
      const y = (amount: number) => bottom - (bottom - top) * (amount - range.low) / (range.high - range.low);
      const accent = style.getPropertyValue('--accent').trim();
      ctx.lineWidth = 1;
      ctx.fillStyle = style.getPropertyValue('--muted').trim();
      ctx.strokeStyle = style.getPropertyValue('--line').trim();
      ctx.textAlign = 'left';
      valueLabels.forEach((value, i) => {
        const line = top + (bottom - top) * i / 3;
        ctx.beginPath(); ctx.moveTo(left, line); ctx.lineTo(axisEnd, line); ctx.stroke();
        ctx.fillText(value, axisEnd + labelOffset, line + 4);
      });
      const formatTime = elapsed < 24 * 60 * 60 * 1000 ? clock : day;
      for (const part of (width < 390 ? [0, .5, 1] : [0, .25, .5, .75, 1])) {
        ctx.textAlign = part === 0 ? 'left' : part === 1 ? 'right' : 'center';
        ctx.fillText(formatTime.format(firstTime + elapsed * part), left + (axisEnd - left) * part, height - 3);
      }
      const line = new Path2D();
      points.forEach(({ time, value }, index) => index ? line.lineTo(x(time), y(value)) : line.moveTo(x(time), y(value)));
      const area = new Path2D(line);
      area.lineTo(axisEnd, bottom); area.lineTo(left, bottom); area.closePath();
      const gradient = ctx.createLinearGradient(0, top, 0, bottom);
      gradient.addColorStop(0, accent + '35'); gradient.addColorStop(1, accent + '03');
      ctx.fillStyle = gradient; ctx.fill(area);
      ctx.strokeStyle = accent; ctx.lineWidth = 1.7; ctx.stroke(line);
      if (focus) {
        ctx.strokeStyle = style.getPropertyValue('--accent-border').trim();
        ctx.beginPath(); ctx.moveTo(x(focus.time), top); ctx.lineTo(x(focus.time), bottom); ctx.stroke();
        ctx.fillStyle = accent;
        ctx.beginPath(); ctx.arc(x(focus.time), y(focus.value), 3.5, 0, 2 * Math.PI); ctx.fill();
      }
    };

    repaint.current = paint;
    paint();
    return () => { repaint.current = undefined; };
  }, [points, range, focus, valueLabels]);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!hasSeries || !element) return;
    const observer = new ResizeObserver(() => repaint.current?.());
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasSeries]);

  if (!hasSeries) return <EmptyState variant="chart" icon={ChartNoAxesCombined} title="当前时段暂无足够数据"
    description="可以切换时间范围查看其他时段。" />;
  return <div className="account-plot" role="group" aria-label={label} tabIndex={0} onBlur={() => setCursor(undefined)}
    onKeyDown={event => {
      const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
      if (!step) return;
      event.preventDefault();
      setCursor(current => Math.max(0, Math.min(points.length - 1, (current ?? points.length) + step)));
    }}>
    <canvas ref={canvas} aria-hidden="true" onPointerLeave={() => setCursor(undefined)} onPointerMove={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      const offset = (event.clientX - rect.left - left) / Math.max(1, axisEndRef.current - left);
      const time = points[0]!.time + (points.at(-1)!.time - points[0]!.time) * offset;
      setCursor(points.reduce((best, point, index) => Math.abs(point.time - time) < Math.abs(points[best]!.time - time) ? index : best, 0));
    }} />
    {focus && <output className="account-chart-point"><time>{dateTime.format(focus.time)}</time><strong>${numberText(focus.value)}</strong></output>}
  </div>;
}
