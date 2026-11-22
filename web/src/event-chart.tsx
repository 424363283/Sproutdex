import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { Button } from 'antd';
import { CandlestickChart } from 'lucide-react';
import type { EntityId, IChartWidgetApi } from '../public/charting_library/charting_library';
import { TradingChart, type ChartFeedFactory } from './chart';
import { EmptyState } from './empty-state';
import { createEventChartFeed, eventTicker } from './event-chart-feed';
import type { EventNamespace, EventOrder, EventSymbol } from './event-contracts-api';
import { createEventPositionLines } from './event-position-lines';
import { priceText } from './market';

const movingAverages = [
  { length: 7, color: '#e9bc66' },
  { length: 25, color: '#62adf7' },
  { length: 99, color: '#ad8ee7' },
];

function addMovingAverages(chart: IChartWidgetApi) {
  void Promise.allSettled(movingAverages.map(({ length, color }) =>
    chart.createStudy('Moving Average', true, false, { length }, { 'plot.color': color, 'plot.linewidth': 1 })));
}

export function EventChart({ symbol, enabled, unavailable, positions, now, marker, onClearMarker, active = true, namespace, streak, celebration }: {
  symbol: EventSymbol; enabled: boolean; unavailable: boolean; positions: readonly EventOrder[]; now: number;
  namespace?: EventNamespace; active?: boolean; marker?: EventOrder; onClearMarker: () => void;
  streak?: ReactNode; celebration?: ReactNode;
}) {
  const replay = marker?.outcome !== 'open' ? marker : undefined;
  const cutoff = replay && Date.parse(replay.expiresAt);
  const createFeed = useCallback<ChartFeedFactory>((reset, report) => createEventChartFeed(cutoff, reset, report, namespace), [cutoff, namespace]);
  const current = useRef({ positions, now });
  current.current = { positions, now };
  const positionLines = useRef<ReturnType<typeof createEventPositionLines> | undefined>(undefined);
  useEffect(() => { positionLines.current?.sync(positions, now); }, [positions, now]);

  const decorate = useCallback((chart: IChartWidgetApi) => {
    if (!replay) {
      const lines = createEventPositionLines(chart, symbol);
      positionLines.current = lines;
      lines.sync(current.current.positions, current.current.now);
      return () => {
        positionLines.current = undefined;
        lines.dispose();
      };
    }
    let cancelled = false;
    const ids: EntityId[] = [];
    const remove = (id: EntityId) => { try { chart.removeEntity(id); } catch { /* The chart has closed. */ } };
    const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const start = seconds(replay.acceptedAt);
    const expiry = seconds(replay.expiresAt);
    const entryPrice = Number(replay.entryPrice);
    const options = { lock: true, disableSelection: true, disableSave: true, disableUndo: true, showInObjectsTree: false };

    async function draw() {
      if (cancelled || chart.symbol() !== eventTicker(symbol)) return;
      const resolution = chart.resolution();
      const span = resolution === '1D' ? 86400 : Number(resolution) * 60;
      await chart.setVisibleRange({ from: start - span * 12, to: expiry + span }, { percentRightMargin: 8 }).catch(() => {});
      if (cancelled) return;
      const add = (id: EntityId) => { if (cancelled) remove(id); else ids.push(id); };
      await Promise.allSettled([
        chart.createShape({ time: start, price: entryPrice }, {
          ...options, shape: 'horizontal_line', text: '入场价', overrides: { linecolor: '#f1c27d', linestyle: 2 },
        }).then(add),
        chart.createShape({ time: expiry }, {
          ...options, shape: 'vertical_line', text: '到期时间', overrides: { linecolor: '#f1c27d', linestyle: 2 },
        }).then(add),
      ]);
    }

    const symbolChanged = chart.onSymbolChanged();
    const ready = () => {
      if (cancelled || chart.symbol() !== eventTicker(symbol)) return;
      symbolChanged.unsubscribe(null, ready);
      chart.dataReady(() => { void draw().catch(() => {}); });
    };
    symbolChanged.subscribe(null, ready);
    ready();
    return () => {
      cancelled = true;
      symbolChanged.unsubscribe(null, ready);
      ids.forEach(remove);
    };
  }, [replay, symbol]);

  return <section id="event-contract-chart" className="panel chart-panel events-price-panel" tabIndex={-1} aria-label={symbol + ' 事件行情'}>
    <header className="panel-head">
      <h2><CandlestickChart size={17} aria-hidden />价格走势</h2>
      <div className="events-chart-meta">{streak}<span className="chart-provider">TradingView</span></div>
    </header>
    {marker && <div className="events-chart-marker">
      <span>订单 #{marker.id} · 入场价 {priceText(marker.entryPrice)}
        {marker.closePrice && <> · 到期价 {priceText(marker.closePrice)}</>}</span>
      <Button type="text" onClick={onClearMarker}>{replay ? '返回实时行情' : '关闭定位'}</Button>
    </div>}
    {unavailable ? <div className="chart-wrap"><EmptyState title="暂无开放标的" variant="chart" /></div> :
      <TradingChart symbol={enabled ? eventTicker(symbol) : undefined} active={active} loading={!enabled}
        createFeed={createFeed} volume={false} allowPageScroll compactOnMobile initialize={addMovingAverages} decorate={decorate} />}
    {celebration}
  </section>;
}
