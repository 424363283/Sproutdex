import type { IChartWidgetApi, IPositionLineAdapter } from '../public/charting_library/charting_library';
import { eventTicker } from './event-chart-feed';
import { eventCountdown, type EventOrder, type EventSymbol } from './event-contracts-api';

type PendingLine = { countdown: string; line?: IPositionLineAdapter };

export function createEventPositionLines(chart: IChartWidgetApi, symbol: EventSymbol) {
  const ticker = eventTicker(symbol);
  const colors = getComputedStyle(document.documentElement);
  const up = colors.getPropertyValue('--positive').trim() || '#35d5a1';
  const down = colors.getPropertyValue('--negative').trim() || '#fa7989';
  const background = colors.getPropertyValue('--panel').trim() || '#10161d';
  const context = {};
  const lines = new Map<string, PendingLine>();
  const symbolChanged = chart.onSymbolChanged();
  const intervalChanged = chart.onIntervalChanged();
  let positions: readonly EventOrder[] = [];
  let now = 0;
  let loaded = false;
  let disposed = false;
  let generation = 0;
  let readyTimer: ReturnType<typeof setTimeout>;

  function remove(line?: IPositionLineAdapter) {
    try { line?.remove(); } catch { /* The chart may already have removed the line. */ }
  }

  function clear() {
    for (const { line } of lines.values()) remove(line);
    lines.clear();
  }

  function refresh() {
    if (disposed || !loaded) return;
    const visible = positions.filter(order => order.symbol === symbol && order.outcome === 'open');
    const active = new Set(visible.map(order => order.id));
    for (const [id, entry] of lines) {
      if (!active.has(id)) {
        remove(entry.line);
        lines.delete(id);
      }
    }

    for (const order of visible) {
      const countdown = eventCountdown(order.expiresAt, now);
      const entry = lines.get(order.id);
      if (entry) {
        if (entry.countdown !== countdown) {
          entry.countdown = countdown;
          entry.line?.setQuantity(countdown);
        }
        continue;
      }

      const next: PendingLine = { countdown };
      lines.set(order.id, next);
      const color = order.direction === 'up' ? up : down;
      const direction = order.direction === 'up' ? '买涨' : '买跌';
      void chart.createPositionLine().then(line => {
        if (lines.get(order.id) !== next) { remove(line); return; }
        next.line = line;
        line.setPrice(Number(order.entryPrice))
          .setText(direction).setQuantity(next.countdown)
          .setTooltip(direction + ' · 订单 #' + order.id + ' · 开仓价 ' + order.entryPrice + ' USD')
          .setLineColor(color).setBodyBorderColor(color).setBodyBackgroundColor(background).setBodyTextColor(color)
          .setQuantityBorderColor(color).setQuantityBackgroundColor(color).setQuantityTextColor('#0b1016')
          .setLineWidth(1).setLineStyle(0).setExtendLeft(false).setLineLength(76);
      }).catch(() => {
        remove(next.line);
        if (lines.get(order.id) === next) lines.delete(order.id);
      });
    }
  }

  function ready() {
    const revision = ++generation;
    clearTimeout(readyTimer);
    loaded = false;
    clear();
    if (chart.symbol() !== ticker) return;
    chart.dataReady(() => {
      if (disposed || revision !== generation) return;
      // TradingView completes the trading pane update after the data-ready notification.
      readyTimer = setTimeout(() => {
        if (disposed || revision !== generation || chart.symbol() !== ticker) return;
        loaded = true;
        refresh();
      }, 100);
    });
  }

  symbolChanged.subscribe(context, ready);
  intervalChanged.subscribe(context, ready);
  ready();

  return {
    sync(next: readonly EventOrder[], time: number) {
      positions = next;
      now = time;
      refresh();
    },
    dispose() {
      disposed = true;
      clearTimeout(readyTimer);
      symbolChanged.unsubscribe(context, ready);
      intervalChanged.unsubscribe(context, ready);
      clear();
    },
  };
}
