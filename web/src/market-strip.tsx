import type { ReactNode } from 'react';
import { compactText, numberText, priceText } from './market';
import { useMarketSlice, type MarketFeed } from './market-feed';
import { QuoteFlash } from './trading-motion';
import type { SymbolName } from './types';

const labels = {
  last: '最新成交', mark: '标记价格', oracle: '预言机价格',
  change: '24h 涨跌', volume: '24h 成交额', interest: '未平仓规模', funding: '资金费率',
};
const metrics = Object.keys(labels) as (keyof typeof labels)[];

export function MarketStrip({ picker, feed, symbol, quote, motion }: {
  picker: ReactNode; feed: MarketFeed; symbol?: SymbolName; quote: string; motion: boolean;
}) {
  const context = useMarketSlice(feed, symbol, value => value.context);
  const last = useMarketSlice(feed, symbol, value => value.trades[0]?.px);
  const stale = useMarketSlice(feed, symbol, value => value.stale);
  const previousDay = Number(context?.prevDayPx);
  const change = last && previousDay > 0 ? (Number(last) / previousDay - 1) * 100 : undefined;
  const volume = context?.dayNtlVlm;
  const interest = context?.openInterest && context.markPx ? String(Number(context.openInterest) * Number(context.markPx)) : undefined;

  const values = {
    last: <strong>{priceText(last)}<QuoteFlash symbol={symbol} price={stale ? undefined : last} motion={motion} /></strong>,
    mark: priceText(context?.markPx),
    oracle: priceText(context?.oraclePx),
    change: <span className={change === undefined ? 'muted' : change >= 0 ? 'positive' : 'negative'}>
      {change === undefined ? '—' : (change >= 0 ? '+' : '') + numberText(change) + '%'}
    </span>,
    volume: <>{compactText(volume)}{volume && <small> {quote}</small>}</>,
    interest: <>{compactText(interest)}{interest && <small> {quote}</small>}</>,
    funding: <span className={Number(context?.funding) < 0 ? 'negative' : 'positive'}>
      {context?.funding ? numberText(Number(context.funding) * 100, 4) + '%' : '—'}
    </span>,
  };

  return <section className="panel market-strip" aria-label="合约行情">
    <div className="market-module" data-market-module="market">{picker}</div>
    {metrics.map(key => <dl key={key} data-market-module={key} className={key === 'last' ? 'market-metric market-price' : 'market-metric'}>
      <dt>{labels[key]}</dt><dd>{values[key]}</dd>
    </dl>)}
  </section>;
}
