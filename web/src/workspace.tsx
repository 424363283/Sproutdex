import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { Responsive, cloneLayout, getBreakpointFromWidth, moveElement, useContainerWidth, verticalCompactor, type Layout, type LayoutItem } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import { TradingShortcuts } from './mobile-terminal';

const storageKey = 'vector-perps.workspace.v6';
const breakpoints = { wide: 1240, desktop: 874, tablet: 531, phone: 0 };
const columns = { wide: 48, desktop: 48, tablet: 24, phone: 1 };
const screens = ['wide', 'desktop', 'tablet', 'phone'] as const;
type Screen = (typeof screens)[number];
type Layouts = Record<Screen, Layout>;
type DefaultLayouts = Record<Screen, readonly [LayoutItem, LayoutItem, LayoutItem, LayoutItem]>;
type Panel = 'chart' | 'book' | 'order' | 'portfolio';

const gap = 2;
const portfolioHeight = 520;
const portfolioRows = 26;
const rowHeight = (portfolioHeight + gap) / portfolioRows - gap;
const dragConfig = {
  handle: '.workspace-drag-handle',
  cancel: 'button:not(.workspace-grip), a, input, select, textarea, [role="tab"], .ant-tabs-tab',
  enableUserSelectHack: false,
};
const desktopResize = { handles: ['e', 's', 'se'] } as const;
const phoneResize = { handles: ['s'] } as const;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const rows = (height: number) => Math.round((height + gap) / (rowHeight + gap));
const minimumRailRows = 36;
const minimumBookRows = 23;
const maxPanelRows = 120;
const bottom = (item: LayoutItem) => item.y + item.h;

function panel(i: Panel, x: number, y: number, w: number, h: number, minW: number, minH: number): LayoutItem {
  return { i, x, y, w, h, minW, minH, maxH: maxPanelRows };
}

function defaults(viewportHeight: number, availableHeight: number): DefaultLayouts {
  const plotHeight = clamp(rows(availableHeight * 2 / 3), minimumBookRows, maxPanelRows - portfolioRows);
  const railHeight = plotHeight + portfolioRows;
  const tabletChart = clamp(rows(viewportHeight * .52), 21, 60);
  const tabletBook = minimumBookRows;
  const phoneChart = rows(clamp(viewportHeight * .59, 320, 425));
  const phoneOrder = rows(940);
  const phoneBook = rows(518);

  return {
    wide: [
      panel('chart', 0, 0, 27, plotHeight, 13, 16),
      panel('book', 27, 0, 10, plotHeight, 10, minimumBookRows),
      panel('order', 37, 0, 11, railHeight, 10, 23),
      panel('portfolio', 0, plotHeight, 37, portfolioRows, 11, 7),
    ],
    desktop: [
      panel('chart', 0, 0, 21, plotHeight, 18, 16),
      panel('book', 21, 0, 13, plotHeight, 13, minimumBookRows),
      panel('order', 34, 0, 14, railHeight, 14, 23),
      panel('portfolio', 0, plotHeight, 34, portfolioRows, 11, 7),
    ],
    tablet: [
      panel('chart', 0, 0, 24, tabletChart, 14, 15),
      panel('book', 0, tabletChart, 12, tabletBook, 11, minimumBookRows),
      panel('order', 12, tabletChart, 12, tabletBook + portfolioRows, 12, 23),
      panel('portfolio', 0, tabletChart + tabletBook, 12, portfolioRows, 11, 7),
    ],
    phone: [
      panel('chart', 0, 0, 1, phoneChart, 1, 13),
      panel('order', 0, phoneChart, 1, phoneOrder, 1, 27),
      panel('book', 0, phoneChart + phoneOrder, 1, phoneBook, 1, 26),
      panel('portfolio', 0, phoneChart + phoneOrder + phoneBook, 1, portfolioRows, 1, 7),
    ],
  };
}

function rightRail(layout: Layout, screen: Screen) {
  if (screen === 'phone') return undefined;
  const order = layout.find(item => item.i === 'order');
  if (!order || order.x + order.w !== columns[screen]) return undefined;
  if (screen !== 'tablet' && order.y !== 0) return undefined;
  return layout.every(item => item === order || bottom(item) <= order.y || item.x + item.w <= order.x)
    ? order : undefined;
}

function withPortfolio(layout: Layout, screen: Screen, seed: LayoutItem): Layout {
  const order = rightRail(layout, screen);
  const w = order?.x ?? columns[screen];
  const canFitLeft = order && w >= (seed.minW ?? 1);
  const y = Math.max(...layout.filter(item => !canFitLeft || item !== order).map(bottom));
  return [...layout, { ...seed, x: 0, y, w: canFitLeft ? w : columns[screen] }];
}

function spanRightRail(layout: Layout, screen: Screen): Layout {
  const order = rightRail(layout, screen);
  if (!order) return layout;
  const h = Math.min(maxPanelRows, Math.max(order.h, ...layout.map(item => bottom(item) - order.y)));
  return h === order.h ? layout : layout.map(item => item === order ? { ...item, h } : item);
}

function upgradePortfolio(layout: Layout, screen: Screen, seed: LayoutItem): Layout {
  const portfolio = layout.find(item => item.i === 'portfolio');
  if (!portfolio || portfolio.h >= seed.h) return layout;

  const enlarged = { ...portfolio, h: seed.h };
  const order = layout.find(item => item.i === 'order');
  if (!order || screen === 'phone' || portfolio.x !== 0 || portfolio.w !== order.x) {
    return layout.map(item => item === portfolio ? enlarged : item);
  }

  const plots = layout.filter(item => item !== order && item !== portfolio && item.y === order.y && bottom(item) === portfolio.y);
  const withAlignedEdge = layout.map(item => item === order ? { ...item, w: columns[screen] - item.x } : item);
  if (plots.length !== (screen === 'tablet' ? 1 : 2) || !rightRail(withAlignedEdge, screen)) {
    return layout.map(item => item === portfolio ? enlarged : item);
  }

  // Use any spare space first, then make room in the aligned charts.
  const spare = Math.max(0, bottom(order) - bottom(portfolio));
  const reclaimed = Math.max(0, Math.min(seed.h - portfolio.h - spare, ...plots.map(item => item.h - (item.minH ?? 1))));
  const y = portfolio.y - reclaimed;
  return withAlignedEdge.map(item => {
    if (item === portfolio) return { ...enlarged, y };
    if (plots.includes(item)) return { ...item, h: item.h - reclaimed };
    if (item.i === 'order') return { ...item, h: Math.max(minimumRailRows, y + enlarged.h - item.y) };
    return item;
  });
}

function migrateSplitSizes(base: DefaultLayouts): Partial<Layouts> {
  const legacy: Record<string, unknown> | null = JSON.parse(localStorage.getItem('vector-perps.workspace.v1') ?? 'null');
  const ratio = (key: string) => {
    const value = legacy?.[key];
    return typeof value === 'number' && value > 0 && value <= 2 ? value : undefined;
  };
  const bookRatio = ratio('book');
  const orderRatio = ratio('order');
  const tabletRatio = ratio('tabletOrder');
  const desktopHeight = ratio('desktopHeight');
  const compactHeight = ratio('compactHeight');
  const result: Partial<Layouts> = {};

  if (bookRatio || orderRatio || desktopHeight) {
    for (const screen of ['wide', 'desktop'] as const) {
      const [chart, book, order] = base[screen];
      const cols = columns[screen];
      const minChart = chart.minW ?? 1;
      const minOrder = order.minW ?? 1;
      const bookWidth = clamp(bookRatio ? Math.round(bookRatio * cols) : book.w, book.minW ?? 1, cols - minChart - minOrder);
      const orderWidth = clamp(orderRatio ? Math.round(orderRatio * cols) : order.w, minOrder, cols - minChart - bookWidth);
      const chartWidth = cols - bookWidth - orderWidth;
      const h = desktopHeight ? clamp(rows(desktopHeight * window.innerHeight), book.minH ?? 1, 60) : chart.h;
      result[screen] = [
        { ...chart, w: chartWidth, h },
        { ...book, x: chartWidth, w: bookWidth, h },
        { ...order, x: chartWidth + bookWidth, w: orderWidth, h },
      ];
    }
  }

  if (tabletRatio || compactHeight) {
    const [chart, book, order] = base.tablet;
    const cols = columns.tablet;
    const h = compactHeight ? clamp(rows(compactHeight * window.innerHeight), chart.minH ?? 1, 60) : chart.h;
    const orderWidth = clamp(tabletRatio ? Math.round(tabletRatio * cols) : order.w, order.minW ?? 1, cols - (book.minW ?? 1));
    result.tablet = [{ ...chart, h }, { ...book, y: h, w: cols - orderWidth }, { ...order, x: cols - orderWidth, y: h, w: orderWidth }];
  }

  if (compactHeight) {
    const [chart, order, book] = base.phone;
    const h = clamp(rows(compactHeight * window.innerHeight), chart.minH ?? 1, 60);
    result.phone = [{ ...chart, h }, { ...order, y: h }, { ...book, y: h + order.h }];
  }
  return result;
}

function loadLayouts(base: DefaultLayouts): Partial<Layouts> {
  try {
    const current = localStorage.getItem(storageKey);
    const v5 = current === null ? localStorage.getItem('vector-perps.workspace.v5') : null;
    const previous = current ?? v5 ?? localStorage.getItem('vector-perps.workspace.v4');
    const legacy = previous === null ? localStorage.getItem('vector-perps.workspace.v3') : null;
    const withPositions = previous ?? legacy;
    const raw = withPositions ?? localStorage.getItem('vector-perps.workspace.v2');
    const saved = raw === null ? migrateSplitSizes(base) : JSON.parse(raw);
    const layouts: Partial<Layouts> = {};
    for (const screen of screens) {
      const items: unknown = saved?.[screen];
      if (!Array.isArray(items)) continue;
      const seeds = withPositions !== null ? base[screen] : base[screen].filter(seed => seed.i !== 'portfolio');
      const valid = seeds.flatMap(seed => {
        const item = items.find(candidate => candidate?.i === seed.i);
        if (!item || ![item.x, item.y, item.w, item.h].every(Number.isInteger)) return [];
        const { x, y, w, h } = item;
        if (x < 0 || y < 0 || y >= maxPanelRows * base[screen].length || w < (seed.minW ?? 1) || x + w > columns[screen] || h < (seed.minH ?? 1) || h > (seed.maxH ?? maxPanelRows)) return [];
        return [{ ...seed, x, y, w, h }];
      });
      if (valid.length === seeds.length) {
        const portfolio = base[screen][3];
        let layout = withPositions === null ? withPortfolio(valid, screen, portfolio) : valid;
        if (legacy !== null) layout = upgradePortfolio(layout, screen, { ...portfolio, h: 13 });
        if (v5 !== null) {
          const savedPortfolio = layout.find(item => item.i === 'portfolio');
          if (savedPortfolio?.h === 36) {
            const rail = rightRail(layout, screen);
            const followsPortfolio = rail && bottom(rail) === bottom(savedPortfolio);
            layout = layout.map(item => item === savedPortfolio ? { ...item, h: portfolio.h }
              : item === rail && followsPortfolio ? { ...item, h: item.h - (savedPortfolio.h - portfolio.h) } : item);
          }
        } else if (current === null) {
          layout = layout.map(item => item.i === 'portfolio' && item.h < portfolio.h ? { ...item, h: portfolio.h } : item);
        }
        layouts[screen] = verticalCompactor.compact(layout, columns[screen]);
      }
    }
    return layouts;
  } catch {
    return {};
  }
}

export function WorkspaceGrip({ label }: { label: string }) {
  return <button type="button" className="workspace-grip" aria-label={'调整' + label + '布局'}
    title={'拖动' + label + '，方向键移动，Shift 加方向键调整大小，双击恢复默认'}>
    <GripVertical size={15} aria-hidden="true" />
  </button>;
}

type WorkspaceProps = Record<Panel, ReactNode>;

export function Workspace({ mobile, ...panels }: WorkspaceProps & { mobile: boolean }) {
  if (!mobile) return <AdjustableWorkspace {...panels} />;

  return <div className="workspace-shell mobile-workspace-shell">
    <TradingShortcuts chart="mobile-trade-chart" portfolio="mobile-trade-portfolio"
      order="mobile-trade-order" book="mobile-trade-book" />
    <div className="workspace mobile-workspace">
      {(['chart', 'portfolio', 'order', 'book'] as const).map(panel => <div key={panel} id={'mobile-trade-' + panel}
        data-workspace-panel={panel} className="workspace-cell mobile-section-target" tabIndex={-1}>{panels[panel]}</div>)}
    </div>
  </div>;
}

function AdjustableWorkspace({ chart, book, order, portfolio }: WorkspaceProps) {
  const initialWidth = document.documentElement.clientWidth || window.innerWidth;
  const { width, containerRef, measureWidth } = useContainerWidth({ initialWidth });
  const containerWidth = width || initialWidth;
  const breakpoint = getBreakpointFromWidth(breakpoints, containerWidth);
  const [viewport, setViewport] = useState(() => ({ height: window.innerHeight, available: 0 }));
  const base = useMemo(() => defaults(viewport.height, viewport.available), [viewport]);
  const [saved, setSaved] = useState(() => loadLayouts(base));
  const [moving, setMoving] = useState(false);
  const movingBreakpoint = useRef<Screen | undefined>(undefined);
  const layouts = useMemo(() => {
    const next: Layouts = { ...base, ...saved };
    for (const screen of ['wide', 'desktop', 'tablet'] as const) {
      next[screen] = spanRightRail(next[screen], screen);
    }
    return next;
  }, [base, saved]);
  const children = useMemo(() => [
    <div key="chart" className="workspace-cell" data-workspace-panel="chart">{chart}</div>,
    <div key="book" className="workspace-cell" data-workspace-panel="book">{book}</div>,
    <div key="order" className="workspace-cell" data-workspace-panel="order">{order}</div>,
    <div key="portfolio" className="workspace-cell" data-workspace-panel="portfolio">{portfolio}</div>,
  ], [chart, book, order, portfolio]);

  useLayoutEffect(() => {
    const shell = containerRef.current;
    if (!shell) return;
    measureWidth();
    const measure = () => {
      const height = window.innerHeight;
      const available = Math.floor(height - shell.getBoundingClientRect().top - window.scrollY);
      setViewport(current => current.height === height && current.available === available ? current : { height, available });
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = new ResizeObserver(measure);
    if (shell.previousElementSibling) observer.observe(shell.previousElementSibling);
    return () => {
      window.removeEventListener('resize', measure);
      observer.disconnect();
    };
  }, [containerRef, measureWidth]);

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); } catch { /* Dragging still works without storage. */ }
  }, [saved]);

  function save(layout: Layout) {
    setSaved(current => ({ ...current, [breakpoint]: layout }));
  }

  function start() {
    movingBreakpoint.current = breakpoint;
    setMoving(true);
  }

  function finish(layout: Layout) {
    const sameBreakpoint = movingBreakpoint.current === breakpoint;
    movingBreakpoint.current = undefined;
    setMoving(false);
    if (sameBreakpoint) save(layout);
  }

  function reset() {
    setSaved(current => {
      if (!current[breakpoint]) return current;
      const next = { ...current };
      delete next[breakpoint];
      return next;
    });
  }

  function keyMove(event: KeyboardEvent<HTMLDivElement>) {
    if (moving || !(event.target instanceof HTMLElement) || !event.target.closest('.workspace-grip')) return;
    if (event.key === 'Enter') { event.preventDefault(); reset(); return; }
    const dx = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const dy = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!dx && !dy) return;
    event.preventDefault();

    const id = event.target.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
    const current = cloneLayout(layouts[breakpoint]);
    const item = current.find(entry => entry.i === id);
    if (!item) return;
    const cols = columns[breakpoint];
    const next = event.shiftKey
      ? current.map(entry => entry === item ? {
        ...entry, w: clamp(entry.w + dx, entry.minW ?? 1, cols - entry.x), h: clamp(entry.h + dy, entry.minH ?? 1, entry.maxH ?? maxPanelRows),
      } : entry)
      : moveElement(current, item, clamp(item.x + dx, 0, cols - item.w), Math.max(0, item.y + dy), true, false, 'vertical', cols);
    save(verticalCompactor.compact(next, cols));
  }

  return <div className="workspace-shell" data-moving={moving || undefined} ref={containerRef} onKeyDown={keyMove}
    onDoubleClick={event => { if (event.target instanceof Element && event.target.closest('.workspace-grip')) reset(); }}>
    <Responsive className="workspace" width={containerWidth} layouts={layouts} breakpoint={breakpoint}
      breakpoints={breakpoints} cols={columns} rowHeight={rowHeight} margin={[gap, gap]} containerPadding={[0, 0]}
      dragConfig={dragConfig} resizeConfig={breakpoint === 'phone' ? phoneResize : desktopResize} compactor={verticalCompactor}
      onDragStart={start} onResizeStart={start} onDragStop={finish} onResizeStop={finish}>
      {children}
    </Responsive>
  </div>;
}
