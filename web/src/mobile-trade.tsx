import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { numberText, priceText } from './market';
import { useMarketSlice, type MarketFeed } from './market-feed';
import { MobileBackBar, MobileViewTabs } from './mobile-terminal';
import type { SymbolName } from './types';

const tradeViews = [
  { value: 'trade', label: '交易', controls: 'phone-trade-desk' },
  { value: 'chart', label: '图表', controls: 'phone-trade-chart' },
] as const;

export type MobileTradeView = (typeof tradeViews)[number]['value'] | 'positions' | 'orders';

export function MobileTrade({ view, onSelect, picker, feed, symbol, chart, book, order, portfolio, positions, orders }: {
  view: MobileTradeView; onSelect: (view: MobileTradeView) => void; picker: ReactNode; feed: MarketFeed; symbol?: SymbolName;
  chart: ReactNode; book: ReactNode; order: ReactNode; portfolio: ReactNode; positions?: number; orders?: number;
}) {
  const quote = useMarketSlice(feed, symbol, value => value.trades[0]?.px ?? value.context?.markPx);
  const indicative = useMarketSlice(feed, symbol, value => value.book?.levels[0][0]?.px ?? value.book?.levels[1][0]?.px);
  const previous = useMarketSlice(feed, symbol, value => value.context?.prevDayPx);
  const change = quote && Number(previous) > 0 ? (Number(quote) / Number(previous) - 1) * 100 : undefined;
  const detail = view === 'positions' || view === 'orders';

  return <main id="trade" className="phone-screen phone-trade">
    <div hidden={detail} className="phone-market-header" aria-label="合约行情">
      {picker}
      <div className="phone-quote">
        <strong>{priceText(quote ?? indicative)}</strong>
        {change !== undefined && <small className={change >= 0 ? 'positive' : 'negative'}>{change >= 0 ? '+' : ''}{numberText(change)}%</small>}
        {!quote && indicative && <small className="muted">盘口参考价</small>}
      </div>
    </div>
    {detail ? <MobileBackBar title={view === 'positions' ? '持仓' : '当前委托'} onBack={() => onSelect('trade')} />
      : <MobileViewTabs label="永续交易视图" views={tradeViews} active={view} onSelect={onSelect} />}
    <div id="phone-trade-desk" hidden={view !== 'trade'}>
      <div className="phone-desk">{order}{book}</div>
      <div className="phone-desk-links">
        <button type="button" onClick={() => onSelect('positions')}>持仓 <span>{positions ?? '—'}</span><ChevronRight size={14} /></button>
        <button type="button" onClick={() => onSelect('orders')}>当前委托 <span>{orders ?? '—'}</span><ChevronRight size={14} /></button>
      </div>
    </div>
    <div id="phone-trade-chart" className="phone-trade-chart" hidden={view !== 'chart'}>{chart}</div>
    {detail && <div className="phone-trade-detail">{portfolio}</div>}
  </main>;
}
