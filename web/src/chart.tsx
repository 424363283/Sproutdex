import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Tabs } from 'antd';
import { CandlestickChart, CircleAlert } from 'lucide-react';
import type { ChartingLibraryWidgetOptions, IChartingLibraryWidget, IChartWidgetApi, ResolutionString } from '../public/charting_library/charting_library';
import { chartResolutions, createChartDatafeed, tickerFor, type CandleStream, type ChartHistoryIssue } from './chart-feed';
import { EmptyState } from './empty-state';
import type { Market, Mode } from './types';
import { WorkspaceGrip } from './workspace';

const libraryPath = '/charting_library/';
type TradingViewModule = typeof import('../public/charting_library/charting_library');
type TradingWindow = Window & { TradingView?: Pick<TradingViewModule, 'widget'> };
let script: Promise<Pick<TradingViewModule, 'widget'>> | undefined;

function loadLibrary() {
  const runtime = (window as TradingWindow).TradingView;
  if (runtime?.widget) return Promise.resolve(runtime);
  if (script) return script;
  script = new Promise<Pick<TradingViewModule, 'widget'>>((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = libraryPath + 'charting_library.standalone.js';
    tag.async = true;
    const failed = () => { tag.remove(); reject(new Error('TradingView 图表资源加载失败')); };
    tag.addEventListener('error', failed, { once: true });
    tag.addEventListener('load', () => {
      const api = (window as TradingWindow).TradingView;
      if (api?.widget) resolve(api);
      else failed();
    }, { once: true });
    document.head.append(tag);
  }).catch(error => { script = undefined; throw error; });
  return script;
}

function chartTheme(style: CSSStyleDeclaration) {
  const color = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const background = color('--chart-background', '#10161d');
  const grid = color('--chart-grid', '#1b2530');
  const up = color('--positive', '#35d5a1');
  const down = color('--negative', '#fa7989');
  const overrides = {
    'paneProperties.backgroundType': 'solid' as const,
    'paneProperties.background': background,
    'paneProperties.backgroundGradientStartColor': background,
    'paneProperties.backgroundGradientEndColor': background,
    'paneProperties.vertGridProperties.color': grid,
    'paneProperties.horzGridProperties.color': grid,
    'scalesProperties.lineColor': color('--chart-axis-line', '#25303c'),
    'scalesProperties.textColor': color('--chart-axis-text', '#96a7b6'),
    'scalesProperties.fontSize': 11,
    'mainSeriesProperties.priceLineColor': '',
    'mainSeriesProperties.candleStyle.upColor': up,
    'mainSeriesProperties.candleStyle.downColor': down,
    'mainSeriesProperties.candleStyle.borderUpColor': up,
    'mainSeriesProperties.candleStyle.borderDownColor': down,
    'mainSeriesProperties.candleStyle.wickUpColor': up,
    'mainSeriesProperties.candleStyle.wickDownColor': down,
    'mainSeriesProperties.candleStyle.drawBody': true,
    'mainSeriesProperties.candleStyle.drawWick': true,
    'mainSeriesProperties.candleStyle.drawBorder': true,
  } satisfies NonNullable<ChartingLibraryWidgetOptions['overrides']>;
  return { background, up, overrides };
}

const volumeColors = { 'volume.color.0': '#a94b65', 'volume.color.1': '#2d927a', 'volume.transparency': 50 };
const studiesOverrides = Object.fromEntries(Object.entries(volumeColors).map(([key, value]) => ['volume.' + key, value]));

type ChartProps = { market?: Market; markets: Market[]; stream: CandleStream; mode: Mode; catalogLoading: boolean; mobile?: boolean; visible?: boolean };
const FundingChart = lazy(() => import('./funding-chart'));

export const PriceChart = memo(function PriceChart(props: ChartProps) {
  return <ChartPanel id="chart-panel" label="行情图表" draggable={!props.mobile}
    renderPrice={active => <PerpetualChart {...props} active={active && props.visible !== false} />}
    renderFunding={() => <Suspense fallback={<EmptyState className="chart-suspense" variant="chart" title="正在加载资金费" loading />}>
      <FundingChart key={props.market?.symbol} symbol={props.market?.symbol} mode={props.mode} />
    </Suspense>} />;
});

export function ChartPanel({ id, label, draggable, renderPrice, renderFunding }: {
  id: string; label: string; draggable?: boolean; renderPrice: (active: boolean) => ReactNode; renderFunding?: () => ReactNode;
}) {
  const [tab, setTab] = useState('price');
  const priceActive = tab === 'price';
  const items = [{ key: 'price', label: '价格走势', children: renderPrice(priceActive) }];
  if (renderFunding) items.push({ key: 'funding', label: '资金费', children: !priceActive && renderFunding() });
  return <section id={id} className="panel chart-panel" aria-label={label}>
    <Tabs className="view-tabs chart-tabs" classNames={draggable ? { header: 'workspace-drag-handle' } : undefined}
      activeKey={tab} onChange={setTab} items={items}
      tabBarExtraContent={{ left: draggable && <WorkspaceGrip label="图表" />, right: priceActive && <span className="chart-provider">TradingView</span> }} />
  </section>;
}

export type ChartFeedFactory = (reset: () => void, report: (issue?: ChartHistoryIssue) => void) => ReturnType<typeof createChartDatafeed>;

function PerpetualChart({ market, markets, stream, mode, catalogLoading, active, mobile }: ChartProps & { active: boolean }) {
  const available = useRef(markets);
  available.current = markets;
  const createFeed = useCallback<ChartFeedFactory>((reset, report) =>
    createChartDatafeed(stream, () => available.current, reset, mode, issue => {
      const affected = issue && available.current.find(row => row.symbol === issue.symbol);
      report(issue && affected ? { ...issue, symbol: tickerFor(affected) } : undefined);
    }), [stream, mode]);
  return <TradingChart symbol={market && tickerFor(market)} active={active} loading={catalogLoading} createFeed={createFeed}
    allowPageScroll={mobile} compactOnMobile={mobile} />;
}

export function TradingChart({ symbol, active, loading, createFeed, volume = true, allowPageScroll = false, compactOnMobile = false, initialize, decorate }: {
  symbol?: string; active: boolean; loading?: boolean; createFeed: ChartFeedFactory;
  initialize?: (chart: IChartWidgetApi) => void;
  volume?: boolean; allowPageScroll?: boolean; compactOnMobile?: boolean; decorate?: (chart: IChartWidgetApi) => () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const widget = useRef<IChartingLibraryWidget | undefined>(undefined);
  const controller = useRef<ReturnType<typeof createChartDatafeed> | undefined>(undefined);
  const activeTab = useRef(active);
  const selected = useRef(symbol);
  const interval = useRef<ResolutionString>('5' as ResolutionString);
  const removeDecoration = useRef<(() => void) | undefined>(undefined);
  const [error, setError] = useState(false);
  const [ready, setReady] = useState(false);
  const [historyIssue, setHistoryIssue] = useState<ChartHistoryIssue>();
  const [nearViewport, setNearViewport] = useState(false);
  const [attempt, retry] = useState(0);
  const hasMarket = Boolean(symbol);
  selected.current = symbol;
  activeTab.current = active;

  useEffect(() => {
    const container = host.current;
    if (!container || nearViewport) return;
    if (typeof IntersectionObserver === 'undefined') { setNearViewport(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setNearViewport(true);
    }, { rootMargin: '160px' });
    observer.observe(container);
    return () => observer.disconnect();
  }, [nearViewport]);

  useEffect(() => {
    if (!hasMarket || !nearViewport || !host.current) return;
    const container = host.current;
    let disposed = false;
    let view: IChartingLibraryWidget | undefined;
    setError(false);
    setReady(false);
    setHistoryIssue(undefined);
    const feed = createFeed(() => {
      const current = widget.current;
      if (!current) return;
      current.resetCache();
      current.activeChart().resetData();
    }, setHistoryIssue);
    controller.current = feed;
    const syncVisibility = () => feed.setPaused(!activeTab.current || document.hidden);
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    void loadLibrary().then(api => {
      if (disposed || !selected.current) return;
      const initial = selected.current;
      const rootStyle = getComputedStyle(document.documentElement);
      const { background, overrides, up } = chartTheme(rootStyle);
      const compact = compactOnMobile && container.clientWidth < 560;
      const displayOverrides = compact ? {
        ...overrides,
        'scalesProperties.fontSize': 10,
        'paneProperties.legendProperties.showSeriesTitle': false,
        'paneProperties.legendProperties.showStudyTitles': false,
        'paneProperties.legendProperties.showStudyValues': false,
      } : overrides;
      view = new api.widget({
        container, datafeed: feed.datafeed, library_path: libraryPath, custom_css_url: '/vector-chart.css',
        symbol: initial, interval: interval.current, autosize: true, locale: 'zh',
        theme: 'dark', timezone: 'Asia/Shanghai', toolbar_bg: background,
        custom_font_family: compact ? 'system-ui' : rootStyle.getPropertyValue('--ui-font').trim(),
        overrides: displayOverrides, settings_overrides: displayOverrides, studies_overrides: studiesOverrides,
        loading_screen: { backgroundColor: background, foregroundColor: up },
        disabled_features: [
          'header_symbol_search', 'symbol_search_hot_key', 'header_compare', 'header_saveload', 'timeframes_toolbar',
          'header_layouttoggle', 'support_multicharts', 'trading_account_manager', 'right_toolbar',
          'show_right_widgets_panel_by_default', 'show_object_tree', 'order_panel',
          ...(compact ? ['header_undo_redo', 'header_quick_search', 'header_screenshot'] as const : []),
          ...(!volume ? ['create_volume_indicator_by_default' as const] : []),
          ...(allowPageScroll ? ['mouse_wheel_scale', 'vert_touch_drag_scroll'] as const : []),
        ],
        enabled_features: ['disable_legend_inplace_symbol_change', ...(compact ? ['hide_left_toolbar_by_default' as const] : [])],
        favorites: { intervals: compact ? chartResolutions.filter(resolution => ['1', '5', '15', '60'].includes(resolution)) : chartResolutions },
      });
      view.onChartReady(() => {
        if (disposed || !view) return;
        widget.current = view;
        view.applyOverrides(displayOverrides);
        const chart = view.activeChart();
        if (!volume) chart.onIntervalChanged().subscribe(null, next => { interval.current = next; });
        for (const study of volume ? chart.getAllStudies() : []) {
          if (/^(?:volume|成交量)(?:$|\s|\()/i.test(study.name)) chart.getStudyById(study.id).applyOverrides(volumeColors);
        }
        initialize?.(chart);
        setReady(true);
        const current = selected.current;
        if (current && current !== initial) void chart.setSymbol(current).catch(() => {});
      });
    }).catch(() => { if (!disposed) setError(true); });
    return () => {
      disposed = true;
      removeDecoration.current?.();
      removeDecoration.current = undefined;
      widget.current = undefined;
      controller.current = undefined;
      document.removeEventListener('visibilitychange', syncVisibility);
      view?.remove();
      feed.dispose();
    };
  }, [createFeed, volume, allowPageScroll, compactOnMobile, initialize, attempt, hasMarket, nearViewport]);

  useEffect(() => {
    controller.current?.setPaused(!active || document.hidden);
    if (!active) return;
    const chart = widget.current?.activeChart();
    if (chart && symbol && chart.symbol() !== symbol) void chart.setSymbol(symbol).catch(() => {});
  }, [symbol, active]);

  useEffect(() => {
    const chart = widget.current?.activeChart();
    if (!ready || !chart || !decorate) return;
    removeDecoration.current = decorate(chart);
    return () => { removeDecoration.current?.(); removeDecoration.current = undefined; };
  }, [ready, decorate, createFeed, attempt]);

  const currentIssue = historyIssue?.symbol === symbol ? historyIssue : undefined;

  return <div className="chart-wrap" data-ready={ready}>
    <div ref={host} className="chart-host" />
    {!hasMarket ? <EmptyState variant="chart" icon={CandlestickChart} loading={loading}
      title={loading ? '正在加载市场' : '等待市场数据'} />
      : !ready ? error ? <EmptyState variant="chart" icon={CircleAlert} title="图表资源加载失败"
        action={<Button onClick={() => retry(n => n + 1)}>重新加载</Button>} />
        : <EmptyState variant="chart" title="正在加载图表" loading />
      : currentIssue && <EmptyState variant="chart" className="price-chart-empty"
        icon={currentIssue.kind === 'error' ? CircleAlert : CandlestickChart}
        title={currentIssue.kind === 'error' ? '暂时无法加载 K 线' : '当前周期暂无 K 线'}
        description="可切换上方周期查看其他行情。"
        action={currentIssue.kind === 'error' && <Button onClick={() => controller.current?.refresh()}>重试</Button>} />}
  </div>;
}
