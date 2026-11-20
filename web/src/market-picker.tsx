import { Button, Input, Popover, Select, type InputRef } from 'antd';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { ArrowDown, ArrowDownUp, ChevronDown, Coins, Search, SearchX } from 'lucide-react';
import {
  memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type RefObject, type ReactNode,
} from 'react';
import { compactText, marketBase, marketName, marketQuote, numberText, pollWhenVisible, priceText } from './market';
import { EmptyState } from './empty-state';
import { marketSection, usEquityName, type MarketSection } from './market-sections';
import type { Market, MarketContext, MarketSummary, Mode, SymbolName } from './types';
import aaveIcon from './coin-icons/aave.png?no-inline';
import adaIcon from './coin-icons/ada.png?no-inline';
import avaxIcon from './coin-icons/avax.png?no-inline';
import bnbIcon from './coin-icons/bnb.png?no-inline';
import btcIcon from './coin-icons/btc.png?no-inline';
import dogeIcon from './coin-icons/doge.png?no-inline';
import ethIcon from './coin-icons/eth.png?no-inline';
import nearIcon from './coin-icons/near.png?no-inline';
import pumpIcon from './coin-icons/pump.png?no-inline';
import solIcon from './coin-icons/sol.png?no-inline';
import suiIcon from './coin-icons/sui.png?no-inline';

const coinIcons: Partial<Record<SymbolName, string>> = {
  AAVE: aaveIcon, ADA: adaIcon, AVAX: avaxIcon, BNB: bnbIcon, BTC: btcIcon, DOGE: dogeIcon,
  ETH: ethIcon, NEAR: nearIcon, PUMP: pumpIcon, SOL: solIcon, SUI: suiIcon,
};

function Token({ market }: { market: Market }) {
  const base = marketBase(market);
  const icon = coinIcons[base];
  return <span className="token" data-coin={base.toLowerCase()} aria-hidden>
    {icon
      ? <img src={icon} alt="" loading="lazy" />
      : <Coins size={14} />}
  </span>;
}

function percentage(value: number, digits = 2, sign = false) {
  return Number.isFinite(value) ? (sign && value > 0 ? '+' : '') + numberText(value, digits) + '%' : '—';
}

const ROW_HEIGHT = 38;
const HEADER_HEIGHT = 38;
const estimateRowSize = () => ROW_HEIGHT;
const cleanSearch = (text: string) => text.toLowerCase().replace(/[\s/\-]/g, '');
const sections = [
  { key: 'perp', label: '永续' },
  { key: 'equity', label: '美股' },
] as const;

type MarketQuote = Pick<MarketContext, 'markPx' | 'prevDayPx' | 'funding' | 'dayNtlVlm' | 'openInterest'>;
type MarketQuotes = ReadonlyMap<SymbolName, MarketQuote>;
type SortKey = 'change' | 'funding' | 'volume';
type Sort = { key: SortKey; direction: 'ascending' | 'descending' };
const NO_QUOTES: MarketQuotes = new Map();
const sortLabels: Record<SortKey, string> = { change: '24h 涨跌', funding: '1h 资金费率', volume: '24h 成交额' };

function quoteNumber(value?: string) {
  return value?.trim() ? Number(value) : NaN;
}

function dayChange(quote?: MarketQuote) {
  const previous = quoteNumber(quote?.prevDayPx);
  return previous > 0 ? (quoteNumber(quote?.markPx) / previous - 1) * 100 : NaN;
}

function sortValue(key: SortKey, quote?: MarketQuote) {
  switch (key) {
    case 'change': return dayChange(quote);
    case 'funding': return quoteNumber(quote?.funding);
    case 'volume': return quoteNumber(quote?.dayNtlVlm);
  }
}

function SortHeader({ column, sort, onSort }: { column: SortKey; sort: Sort; onSort: (key: SortKey) => void }) {
  const direction = sort.key === column ? sort.direction : undefined;
  return <th scope="col" aria-sort={direction}>
    <button type="button" className="market-sort" onClick={() => onSort(column)}>
      {sortLabels[column]}
      {direction
        ? <ArrowDown size={11} data-direction={direction} aria-hidden="true" />
        : <ArrowDownUp size={11} aria-hidden="true" />}
    </button>
  </th>;
}

function sameQuote(a: MarketQuote, b: MarketQuote) {
  return a.markPx === b.markPx && a.prevDayPx === b.prevDayPx && a.funding === b.funding &&
    a.dayNtlVlm === b.dayNtlVlm && a.openInterest === b.openInterest;
}

function useMarketSummaries(mode: Mode) {
  const [quotes, setQuotes] = useState<MarketQuotes>(NO_QUOTES);
  useEffect(() => pollWhenVisible(async signal => {
    try {
      const response = await fetch('/v1/market-summaries', {
        headers: { 'X-DEX-Mode': mode }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!response.ok) throw new Error('行情暂不可用');
      const summaries: MarketSummary[] = await response.json();
      if (!signal.aborted) setQuotes(previous => {
        const next = new Map<SymbolName, MarketQuote>();
        let dirty = false;
        for (const { symbol, context } of summaries) {
          if (!context) continue;
          const existing = previous.get(symbol);
          if (existing && sameQuote(existing, context)) next.set(symbol, existing);
          else { next.set(symbol, context); dirty = true; }
        }
        return dirty || previous.size !== next.size ? next : previous;
      });
    } catch { /* Keep the last successful quotes through a temporary network error. */ }
    return 5000;
  }), [mode]);
  return quotes;
}

const MarketRow = memo(function MarketRow({ item, quote, selected, index, onSelect, onFocus }: {
  item: Market; quote?: MarketQuote; selected: boolean; index: number;
  onSelect: (symbol: SymbolName) => void; onFocus: (symbol: SymbolName) => void;
}) {
  const mark = quoteNumber(quote?.markPx);
  const change = dayChange(quote);
  const base = marketBase(item);
  const currency = marketQuote(item);
  const subtitle = usEquityName(item) ?? marketName(base);
  const funding = quoteNumber(quote?.funding) * 100;
  const notional = quote?.openInterest && quote.markPx ? String(Number(quote.openInterest) * mark) : undefined;
  return <tr data-current={selected} aria-rowindex={index + 2} onClick={() => onSelect(item.symbol)}>
    <th scope="row">
      <button className="market-row-button" data-market-index={index} aria-current={selected ? 'true' : undefined}
        onFocus={() => onFocus(item.symbol)} onClick={event => { event.stopPropagation(); onSelect(item.symbol); }}>
        <Token market={item}/>
        <span className="market-row-label" title={item.symbol + ' / ' + currency}>
          <strong>{base}<span> / {currency}</span></strong><small>{subtitle}</small>
        </span>
        <b className="market-leverage">{item.maxLeverage}×</b>
      </button>
    </th>
    <td>{priceText(quote?.markPx)}</td>
    <td className={change > 0 ? 'positive' : change < 0 ? 'negative' : undefined}>{percentage(change, 2, true)}</td>
    <td className={funding > 0 ? 'positive' : funding < 0 ? 'negative' : undefined}>{percentage(funding, 4)}</td>
    <td>{compactText(quote?.dayNtlVlm)}</td>
    <td>{compactText(notional)}</td>
  </tr>;
});

function spacer(height: number, key: string) {
  return height > 0 && <tr className="market-spacer" key={key} aria-hidden="true"><td colSpan={6} style={{ height }}/></tr>;
}

function MarketList({ mode, market, markets, search, onClose, onSelect }: {
  mode: Mode;
  market?: Market; markets: Market[]; search: RefObject<InputRef | null>;
  onClose: () => void; onSelect: (symbol: SymbolName) => void;
}) {
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [section, setSection] = useState<MarketSection>(() => market && marketSection(market) === 'equity' ? 'equity' : 'perp');
  const [quoteFilter, setQuoteFilter] = useState('');
  const [sort, setSort] = useState<Sort>({ key: 'volume', direction: 'descending' });
  const [focused, setFocused] = useState<SymbolName>();
  const [ranking, setRanking] = useState<MarketQuotes>();
  const heading = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | undefined>(undefined);
  const quotes = useMarketSummaries(mode);

  // Keep row positions stable while live values update. Explicit sorting uses the latest data.
  useEffect(() => {
    if (!ranking && quotes.size) setRanking(quotes);
  }, [quotes, ranking]);

  const indexed = useMemo(() => markets.filter(item => marketSection(item) === section).map(item => {
    const base = marketBase(item);
    const quote = marketQuote(item);
    return { item, quote, searchKey: cleanSearch([item.symbol, base + quote, usEquityName(item) ?? marketName(base)].join(' ')) };
  }), [markets, section]);

  const currencies = useMemo(() => {
    const values = [...new Set(indexed.map(entry => entry.quote))].sort();
    return [{ value: '', label: '全部报价' }, ...values.map(value => ({ value, label: value }))];
  }, [indexed]);
  const currency = currencies.some(option => option.value === quoteFilter) ? quoteFilter : '';

  const ordered = useMemo(() => indexed.map(entry => ({
    ...entry, value: sortValue(sort.key, ranking?.get(entry.item.symbol)),
  })).sort((a, b) => {
    // Nominal volume is comparable only within the same quote currency.
    if (!Number.isFinite(a.value)) return Number.isFinite(b.value) ? 1 : 0;
    if (!Number.isFinite(b.value)) return -1;
    if (sort.key === 'volume' && a.quote !== b.quote) {
      return a.quote === 'USDC' ? -1 : b.quote === 'USDC' ? 1 : a.quote.localeCompare(b.quote);
    }
    return sort.direction === 'ascending' ? a.value - b.value : b.value - a.value;
  }), [indexed, ranking, sort]);

  const rows = useMemo(() => {
    const term = cleanSearch(deferredQuery.trim());
    return ordered.filter(({ quote, searchKey }) => (!currency || currency === quote) && (!term || searchKey.includes(term)));
  }, [ordered, deferredQuery, currency]);

  const focusedIndex = focused ? rows.findIndex(row => row.item.symbol === focused) : -1;
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    if (focusedIndex >= 0 && !indexes.includes(focusedIndex)) indexes.push(focusedIndex);
    return indexes.sort((a, b) => a - b);
  }, [focusedIndex]);

  const getScrollElement = useCallback(() => viewport.current, []);
  const getItemKey = useCallback((index: number) => rows[index]?.item.symbol ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement,
    getItemKey,
    estimateSize: estimateRowSize,
    overscan: 5,
    scrollMargin: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT,
    rangeExtractor,
  });
  const windowRows = virtualizer.getVirtualItems();

  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
    pendingFocus.current = undefined;
    setFocused(undefined);
  }, [deferredQuery, currency, section, sort]);

  useLayoutEffect(() => {
    if (pendingFocus.current === undefined) return;
    const next = viewport.current?.querySelector<HTMLButtonElement>('[data-market-index="' + pendingFocus.current + '"]');
    if (next) {
      pendingFocus.current = undefined;
      next.focus({ preventScroll: true });
    }
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    const target = event.target;
    if (!(target instanceof HTMLElement) || event.nativeEvent.isComposing) return;
    const isSearch = target === search.current?.input;
    const row = target.closest<HTMLElement>('[data-market-index]');
    if (!(isSearch || row) || !rows.length || query !== deferredQuery) return;
    if (isSearch && event.key === 'Enter') {
      event.preventDefault();
      onSelect(rows[0]!.item.symbol);
      return;
    }
    const from = Number(row?.dataset.marketIndex);
    let index: number;
    switch (event.key) {
      case 'ArrowDown': index = isSearch ? 0 : from + 1; break;
      case 'ArrowUp': index = isSearch ? rows.length - 1 : from - 1; break;
      case 'Home': if (isSearch) return; index = 0; break;
      case 'End': if (isSearch) return; index = rows.length - 1; break;
      default: return;
    }
    index = Math.max(0, Math.min(rows.length - 1, index));
    event.preventDefault();
    virtualizer.scrollToIndex(index, { align: 'auto' });
    pendingFocus.current = index;
    setFocused(rows[index]!.item.symbol);
  }

  function sortBy(key: SortKey) {
    setRanking(quotes.size ? quotes : undefined);
    setSort(current => ({ key, direction: current.key === key && current.direction === 'descending' ? 'ascending' : 'descending' }));
  }

  const rendered: ReactNode[] = [];
  let offset = HEADER_HEIGHT;
  for (const row of windowRows) {
    const entry = rows[row.index]!;
    rendered.push(spacer(row.start - offset, 'gap-' + row.key));
    rendered.push(<MarketRow key={row.key} item={entry.item} quote={quotes.get(entry.item.symbol)}
      selected={entry.item.symbol === market?.symbol} index={row.index} onSelect={onSelect} onFocus={setFocused} />);
    offset = row.end;
  }
  rendered.push(spacer(virtualizer.getTotalSize() + HEADER_HEIGHT - offset, 'gap-end'));

  const filtered = currency || Boolean(deferredQuery.trim());
  return <section className="market-picker" role="dialog" aria-labelledby={heading} onKeyDown={onKeyDown}>
    <div className="market-picker-head">
      <div><h2 id={heading}>合约市场</h2><span>{filtered ? rows.length + ' / ' : ''}{indexed.length} 个合约</span></div>
      <Input ref={search} aria-label="搜索合约" placeholder={section === 'equity' ? '搜索股票代码、公司名或交易对' : '搜索币种、名称或交易对'} prefix={<Search size={15} />}
        value={query} onChange={event => setQuery(event.target.value)} allowClear />
    </div>
    <div className="market-picker-filters">
      <div className="market-filter-types" aria-label="市场分类" role="group">
        {sections.map(({ key, label }) => <Button type="text" className="market-filter-button" aria-pressed={section === key}
          key={key} onClick={() => { if (section !== key) { setSection(key); setQuoteFilter(''); } }}>{label}</Button>)}
      </div>
      {currencies.length > 2 && <Select className="market-quote-select" aria-label="报价币筛选" value={currency}
        options={currencies} onChange={setQuoteFilter} popupMatchSelectWidth={false} virtual={false} />}
    </div>
    <div className="market-picker-scroll" ref={viewport}>
      <table className="market-picker-table" aria-rowcount={rows.length + 1} aria-busy={query !== deferredQuery}>
        <thead><tr aria-rowindex={1}>
          <th scope="col">合约</th>
          <th scope="col">标记价格</th>
          <SortHeader column="change" sort={sort} onSort={sortBy} />
          <SortHeader column="funding" sort={sort} onSort={sortBy} />
          <SortHeader column="volume" sort={sort} onSort={sortBy} />
          <th scope="col">未平仓规模</th>
        </tr></thead>
        <tbody>{rendered}</tbody>
      </table>
      {rows.length === 0 && (query !== deferredQuery ? <EmptyState title="正在筛选合约" variant="compact" loading />
        : filtered ? <EmptyState title="未找到匹配的合约" icon={SearchX} variant="compact"
          description="试试其他关键词或报价币。"
          action={<Button onClick={() => { setQuery(''); setQuoteFilter(''); search.current?.focus(); }}>清除筛选</Button>} />
          : <EmptyState title="此分类暂无合约" icon={Coins} variant="compact" description="可切换分类查看其他合约。" />)}
    </div>
    {rows.length > 0 && <p className="market-scroll-hint">横向滑动查看其余指标</p>}
  </section>;
}

export const MarketPicker = memo(function MarketPicker({ mode, market, markets, loading, onSelect }: {
  mode: Mode; market?: Market; markets: Market[]; loading: boolean; onSelect: (symbol: SymbolName) => void;
}) {
  const [open, setOpen] = useState(false);
  const [cycle, setCycle] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<InputRef>(null);
  const equityName = market && usEquityName(market);
  const hasMarkets = markets.some(item => marketSection(item));

  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  const select = useCallback((symbol: SymbolName) => {
    onSelect(symbol);
    close();
  }, [onSelect, close]);

  return <div className="market-select">
    <Popover content={<MarketList key={cycle} mode={mode} market={market} markets={markets} search={search} onClose={close} onSelect={select} />} trigger="click" placement="bottomLeft" align={{ offset: [-12, 4] }} open={open} arrow={false}
      destroyOnHidden classNames={{ root: 'market-popover' }}
      afterOpenChange={shown => {
        if (shown && !matchMedia('(pointer: coarse)').matches &&
          (document.activeElement === trigger.current || document.activeElement === document.body)) {
          search.current?.focus({ preventScroll: true });
        }
      }}
      onOpenChange={next => {
        if (next) setCycle(current => current + 1);
        setOpen(next);
      }}>
      <Button ref={trigger} type="text" className="market-trigger" aria-label="切换永续合约"
        aria-haspopup="dialog" aria-expanded={open} disabled={!hasMarkets}
        title={market && market.symbol + ' / ' + marketQuote(market)}>
        {market && <Token market={market} />}
        <span className="market-name">
          <strong>{market ? <>{marketBase(market)}<span> / {marketQuote(market)}</span></> : '永续合约'}</strong>
          <small>{market ? equityName ? equityName + ' · 美股永续' : (market.dex ?? marketName(market.symbol)) + ' · 永续'
            : loading ? '正在加载市场' : '等待行情服务'}</small>
        </span>
        {market && <span className="market-leverage market-trigger-leverage">{market.maxLeverage}×</span>}
        <ChevronDown size={15} />
      </Button>
    </Popover>
  </div>;
});
