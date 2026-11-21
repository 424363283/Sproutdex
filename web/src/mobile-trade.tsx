import type { ReactNode } from 'react';
import { numberText, priceText } from './market';
import { useMarketSlice, type MarketFeed } from './market-feed';
import { MobileViewTabs } from './mobile-terminal';
import type { SymbolName } from './types';

const tradeViews = [
  { value: 'trade', label: '交易', controls: 'phone-trade-desk' },
  { value: 'chart', label: '图表', controls: 'phone-trade-chart' },
] as const;

export type MobileTradeView = (typeof tradeViews)[number]['value'];

export function MobileTrade({ view, onSelect, picker, feed, symbol, chart, book, order, portfolio }: {
  view: MobileTradeView; onSelect: (view: MobileTradeView) => void; picker: ReactNode; feed: MarketFeed; symbol?: SymbolName;
  chart: ReactNode; book: ReactNode; order: ReactNode; portfolio: ReactNode;
}) {
  const quote = useMarketSlice(feed, symbol, value => value.trades[0]?.px ?? value.context?.markPx);
  const indicative = useMarketSlice(feed, symbol, value => value.book?.levels[0][0]?.px ?? value.book?.levels[1][0]?.px);
  const previous = useMarketSlice(feed, symbol, value => value.context?.prevDayPx);
  const change = quote && Number(previous) > 0 ? (Number(quote) / Number(previous) - 1) * 100 : undefined;

  return <main id="trade" className="phone-screen phone-trade">
    <div className="phone-market-header" aria-label="合约行情">
      {picker}
      <div className="phone-quote">
        <strong>{priceText(quote ?? indicative)}</strong>
        {change !== undefined && <small className={change >= 0 ? 'positive' : 'negative'}>{change >= 0 ? '+' : ''}{numberText(change)}%</small>}
        {!quote && indicative && <small className="muted">盘口参考价</small>}
      </div>
    </div>
    <MobileViewTabs label="永续交易视图" views={tradeViews} active={view} onSelect={onSelect} />
    <div id="phone-trade-desk" hidden={view !== 'trade'}>
      <div className="phone-desk">{order}{book}</div>
      {portfolio}
    </div>
    <div id="phone-trade-chart" className="phone-trade-chart" hidden={view !== 'chart'}>{chart}</div>
  </main>;
}
