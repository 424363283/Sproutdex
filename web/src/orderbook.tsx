import { memo, useLayoutEffect, useRef, useState } from 'react';
import { Segmented, Select, Tabs } from 'antd';
import { Activity, CircleAlert, ListOrdered } from 'lucide-react';
import Decimal from 'decimal.js';
import { bookPrecisions, groupDemoLevels, useLiveGroupedBook } from './book-aggregation';
import { bookHasGap } from './book-display';
import { EmptyState } from './empty-state';
import { numberText, priceDigits, priceText, timeText } from './market';
import { useDepthRecovery, useMarketSlice, type MarketFeed } from './market-feed';
import type { Level, Mode, QuantityUnit, SymbolName, TapeTrade } from './types';
import { WorkspaceGrip } from './workspace';

const marketTabs = [
  { key: 'book', label: '订单簿' },
  { key: 'trades', label: '最近成交' },
];
const bookViews = [
  { value: 'stacked', label: '买卖上下' },
  { value: 'bids', label: '仅买盘' },
  { value: 'asks', label: '仅卖盘' },
] as const;
type BookView = (typeof bookViews)[number]['value'];
type BookSide = 'bids' | 'asks';
const viewOptions = bookViews.map(({ value, label }) => ({
  value, title: label,
  label: <><span className="book-view-icon" data-view={value} aria-hidden="true" /><span className="sr-only">{label}</span></>,
}));

const TapeRow = memo(function TapeRow({ trade, digits }: { trade: TapeTrade; digits: number }) {
  return <div className="depth-row tape-row">
    <span className={trade.side === 'B' ? 'positive' : 'negative'}>{priceText(trade.px)}</span>
    <span>{numberText(trade.sz, digits)}</span><time>{timeText(trade.time)}</time>
  </div>;
});

export function OrderBook({ symbol, base, quote, mode, feed, sizeDecimals = 4, mobile, onPrice }: {
  symbol?: SymbolName; base: string; quote: string; mode: Mode; feed: MarketFeed; sizeDecimals?: number; mobile?: boolean; onPrice: (price: string) => void;
}) {
  const [tab, setTab] = useState('book');
  const [view, setView] = useState<BookView>('stacked');
  const book = useMarketSlice(feed, symbol, value => tab === 'book' ? value.book : undefined);
  const trades = useMarketSlice(feed, symbol, value => tab === 'trades' ? value.trades : undefined);
  const last = useMarketSlice(feed, symbol, value => tab === 'book' ? value.trades[0] : undefined);
  const mark = useMarketSlice(feed, symbol, value => tab === 'book' && !value.trades.length ? value.context?.markPx : undefined);
  const stale = useMarketSlice(feed, symbol, value => value.stale);
  const [visibleRows, setVisibleRows] = useState(1);
  const [precision, setPrecision] = useState('raw');
  const [quantityUnit, setQuantityUnit] = useState<QuantityUnit>('base');
  const depthSlot = useRef<HTMLDivElement>(null);

  const bestBid = book?.levels[0][0]?.px;
  const bestAsk = book?.levels[1][0]?.px;
  const spread = bestAsk && bestBid ? new Decimal(bestAsk).minus(bestBid).toFixed() : undefined;
  const price = last?.px ?? mark ?? (bestBid && bestAsk ? new Decimal(bestBid).plus(bestAsk).div(2).toFixed() : undefined);
  const precisionOptions = bookPrecisions(bestBid ?? bestAsk ?? price, sizeDecimals);
  const activePrecision = precisionOptions.find(option => option.value === precision);
  const grouped = activePrecision && activePrecision.value !== 'raw' ? activePrecision : undefined;
  const visibleSide = view === 'bids' ? 0 : view === 'asks' ? 1 : undefined;
  useDepthRecovery(feed, symbol, mode === 'mainnet' && tab === 'book' && !grouped && !stale && bookHasGap(book, mobile ? 6 : visibleRows, visibleSide));
  const liveGroup = useLiveGroupedBook(mode, symbol, tab === 'book' ? grouped?.value : undefined);
  const rowLimit = mobile ? 6 : visibleRows;
  const levels = grouped && mode !== 'demo' ? liveGroup?.book?.levels : book?.levels;
  const hasDepth = Boolean(levels && (visibleSide === undefined ? levels[0].length || levels[1].length : levels[visibleSide].length));
  const bids = (grouped && mode === 'demo' && levels ? groupDemoLevels(levels[0], grouped.step, false) : levels?.[0])?.slice(0, rowLimit) ?? [];
  const asks = (grouped && mode === 'demo' && levels ? groupDemoLevels(levels[1], grouped.step, true) : levels?.[1])?.slice(0, rowLimit) ?? [];
  const groupStatus = grouped && mode !== 'demo' && !liveGroup?.book
    ? liveGroup?.failed ? '聚合盘口暂不可用' : '正在加载聚合盘口'
    : undefined;
  const total = (orders: Level[]) => orders.reduce((sum, o) => sum + Number(o.sz), 0);
  const bidSize = total(bids);
  const askSize = total(asks);
  const max = Math.max(bidSize, askSize, 1);
  const buyRatio = bidSize + askSize > 0 ? Math.round(100 * bidSize / (bidSize + askSize)) : undefined;
  const quoteUnit = quantityUnit === 'quote';
  const unit = quoteUnit ? quote : base;
  const displayedDigits = quoteUnit ? 2 : sizeDecimals;
  const unitHint = quoteUnit && grouped ? '聚合盘口按档位价格折算金额' : undefined;
  const priceClass = last?.side === 'A' ? 'negative' : 'positive';

  useLayoutEffect(() => {
    const slot = depthSlot.current;
    if (!slot) return;
    const fitRows = () => {
      const rowHeight = parseFloat(getComputedStyle(slot).getPropertyValue('--book-row-height'));
      if (rowHeight > 0 && slot.clientHeight > 0) setVisibleRows(Math.floor(slot.clientHeight / rowHeight));
    };
    fitRows();
    const observer = new ResizeObserver(fitRows);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [tab, view, hasDepth]);

  function renderSide(side: BookSide) {
    const reversed = view === 'stacked' && side === 'asks';
    const orders = side === 'bids' ? bids : asks;
    const liveDepth = grouped ? undefined : book?.liveDepth?.[side === 'bids' ? 0 : 1];
    let cumulative = 0;
    let displayedTotal = 0;
    const rows = orders.map((level, index) => {
      cumulative += Number(level.sz);
      const size = quoteUnit ? Number(level.sz) * Number(level.px) : Number(level.sz);
      displayedTotal += size;
      const cached = liveDepth !== undefined && index >= liveDepth;
      return <button type="button" className={'depth-row ' + side} key={level.px} onClick={() => onPrice(level.px)}
        disabled={Number(level.px) <= 0} data-cached={cached || undefined}
        title={cached ? '最近一次全量快照 · 填入限价单价格' : '填入限价单价格'}>
        <i className="depth-fill" style={{ width: (cumulative / max * 100) + '%' }} />
        <span>{priceText(level.px)}</span><span>{numberText(size, displayedDigits)}</span>
        {!mobile && <span>{numberText(displayedTotal, displayedDigits)}</span>}
      </button>;
    });
    return <div className="depth-slot" ref={reversed ? undefined : depthSlot}>
      <div className={'depth-side ' + (side === 'bids' ? 'bid-side' : 'ask-side')}
        data-reversed={reversed || undefined}
        role="group" aria-label={side === 'bids' ? '买盘档位' : '卖盘档位'}>
        <div>{reversed ? rows.reverse() : rows}</div>
      </div>
    </div>;
  }

  const priceHeader = <div className="depth-label"><span>价格 ({quote})</span><span title={unitHint}>数量 ({unit})</span><span title={unitHint}>累计 ({unit})</span></div>;
  const mid = <div className="book-mid"><strong className={priceClass}>{priceText(price)}</strong>
    <span>价差 <b>{numberText(spread, Math.max(priceDigits(bestBid), priceDigits(bestAsk)))}</b></span></div>;

  if (mobile) return <section className="phone-book" aria-label="盘口">
    <h2>盘口</h2>
    <div className="depth-label"><span>价格</span><span>数量</span></div>
    {hasDepth && renderSide('asks')}
    <div className="book-mid"><strong className={priceClass}>{priceText(price)}</strong></div>
    {hasDepth ? renderSide('bids') : <p className="muted">{stale ? '等待盘口数据' : '暂无盘口挂单'}</p>}
  </section>;

  const body = tab === 'book' ? <>
      <div className="depth-toolbar">
        <Segmented<BookView> className="book-view-switch" aria-label="盘口视图"
          options={viewOptions} value={view} onChange={setView} />
        <Select className="book-precision-select" variant="borderless" aria-label="价格聚合档位" value={activePrecision?.value ?? precisionOptions[0]?.value}
          options={precisionOptions} disabled={precisionOptions.length <= 1} virtual={false}
          placeholder="—" onChange={setPrecision} popupMatchSelectWidth={false} />
        <Select className="book-unit-select" variant="borderless" aria-label="盘口数量单位" value={quantityUnit} onChange={setQuantityUnit}
          disabled={!symbol} virtual={false} options={[{ value: 'base', label: base }, { value: 'quote', label: quote }]} popupMatchSelectWidth={false} />
      </div>
      {!hasDepth ? <>
        {priceHeader}
        {price !== undefined && mid}
        <div className="book-empty-slot">
          <EmptyState variant="compact" icon={liveGroup?.failed && groupStatus ? CircleAlert : ListOrdered}
            title={groupStatus ?? (!levels ? '等待盘口数据' : view === 'bids' ? '暂无买盘' : view === 'asks' ? '暂无卖盘' : '暂无盘口挂单')}
            loading={Boolean(groupStatus && !liveGroup?.failed)} />
        </div>
      </> : view === 'stacked' ? <>
        {priceHeader}
        {renderSide('asks')}
        {mid}
        {renderSide('bids')}
      </> : <>
        {mid}
        {priceHeader}
        {renderSide(view)}
      </>}
      {hasDepth && <div className="depth-balance" title="当前显示档位内的挂单数量比例">
        {buyRatio === undefined ? <span>—</span> : <>
          <span className="positive">买 {buyRatio}%</span>
          <div className="depth-ratio"><i style={{ width: buyRatio + '%' }}/></div>
          <span className="negative">卖 {100 - buyRatio}%</span>
        </>}
      </div>}
    </> : <>
      <div className="depth-label"><span>价格 ({quote})</span><span>数量</span><span>时间</span></div>
      <div className="tape">{trades?.length ? trades.map(trade => <TapeRow key={trade.time + '/' + trade.tid} trade={trade} digits={sizeDecimals} />)
        : <div className="book-empty-slot"><EmptyState variant="compact" icon={Activity}
          title={stale ? '等待最近成交' : '暂无最近成交'} /></div>}</div>
    </>;

  return <section id="orderbook-panel" className="panel book-panel" aria-label="市场数据">
    <Tabs activeKey={tab} onChange={setTab} destroyOnHidden className="view-tabs book-tabs"
      classNames={{ header: 'workspace-drag-handle' }} tabBarExtraContent={{ left: <WorkspaceGrip label="盘口" /> }}
      items={marketTabs.map(item => ({ ...item, children: item.key === tab ? body : undefined }))} />
  </section>;
}
