import { Button, Input, Popover, type InputRef } from 'antd';
import { ArrowDown, ArrowDownUp, ChevronDown, Search, SearchX, Star } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { EmptyState } from './empty-state';
import { EventAssetIcon } from './event-asset-icon';
import { eventProfitBps, type EventAsset, type EventMarket, type EventMarkets, type EventSymbol } from './event-contracts-api';
import { priceText } from './market';

const favoritesKey = 'sprout.event-markets.favorites.v1';
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 2 });
export const eventRateText = (bps: number) => percent.format(bps / 10000);

function readFavorites(): EventSymbol[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? '[]');
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}

const sortColumns = [
  { key: 'symbol', label: '标的' }, { key: 'price', label: '预言机价' }, { key: 'rate', label: '赔付率' },
] as const;
type SortKey = (typeof sortColumns)[number]['key'];
type Sort = { key: SortKey; direction: 'ascending' | 'descending' };
const cleanSearch = (value: string) => value.toLowerCase().replace(/[\s/·_-]/g, '');

function FavoriteButton({ asset, active, onToggle }: {
  asset: EventAsset; active: boolean; onToggle: () => void;
}) {
  return <Button type="text" className="event-favorite" icon={<Star size={17} fill={active ? 'currentColor' : 'none'} />}
    aria-label={asset.symbol + '/USD 自选'} aria-pressed={active} title={active ? '取消自选' : '加入自选'}
    onClick={event => { event.stopPropagation(); onToggle(); }} />;
}

type Props = {
  selected: EventAsset;
  assets: EventAsset[];
  markets: EventMarket[];
  quotes?: EventMarkets['quotes'];
  onSelect: (symbol: EventSymbol) => void;
};

export function EventMarketPicker({ selected, assets, markets, quotes, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [favorites, setFavorites] = useState(readFavorites);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>();
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<InputRef>(null);
  const dialogId = useId();
  const selectedAvailable = assets.some(asset => asset.symbol === selected.symbol);

  function toggleFavorite(symbol: EventSymbol) {
    const next = favorites.includes(symbol) ? favorites.filter(value => value !== symbol) : [...favorites, symbol];
    setFavorites(next);
    try { localStorage.setItem(favoritesKey, JSON.stringify(next)); } catch { /* Keep the current page selection. */ }
  }

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function onEscape(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }

  const term = cleanSearch(query);
  const rows = open ? assets.flatMap(asset => {
    if (favoritesOnly && !favorites.includes(asset.symbol)) return [];
    if (term && ![asset.symbol, asset.symbol + '/USD', asset.name, asset.oracleSymbol]
      .some(value => cleanSearch(value).includes(term))) return [];
    const rates = markets.filter(row => row.symbol === asset.symbol)
      .flatMap(row => [eventProfitBps(row, 'up'), eventProfitBps(row, 'down')]);
    const range = rates.length ? [Math.min(...rates), Math.max(...rates)] as const : undefined;
    return [{ asset, price: quotes?.[asset.symbol]?.price, range }];
  }) : [];
  if (sort) rows.sort((a, b) => {
    const direction = sort.direction === 'ascending' ? 1 : -1;
    if (sort.key === 'symbol') return a.asset.symbol.localeCompare(b.asset.symbol) * direction;
    const values = sort.key === 'price' ? [a.price, b.price] : [a.range?.[1], b.range?.[1]];
    const [left, right] = values;
    if (left === undefined) return right === undefined ? 0 : 1;
    if (right === undefined) return -1;
    return (Number(left) - Number(right)) * direction;
  });

  function select(asset: EventAsset) {
    onSelect(asset.symbol);
    close();
  }

  const content = <section id={dialogId} className="event-market-picker" role="dialog" aria-label="选择事件合约" onKeyDown={onEscape}>
    <div className="event-picker-search">
      <Input ref={search} aria-label="搜索事件合约" placeholder="搜索标的、名称或交易对" prefix={<Search size={16} />}
        value={query} onChange={event => setQuery(event.target.value)} allowClear />
    </div>
    <div className="event-picker-filters" role="group" aria-label="事件合约分类">
      <button type="button" aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(true)}>自选</button>
      <button type="button" aria-pressed={!favoritesOnly} onClick={() => setFavoritesOnly(false)}>全部合约</button>
    </div>
    <div className="event-picker-scroll">
      <table className="event-picker-table">
        <thead><tr>
          <th scope="col"><span className="sr-only">自选</span></th>
          {sortColumns.map(({ key, label }) => <th scope="col" key={key} aria-sort={sort?.key === key ? sort.direction : undefined}>
            <button type="button" className="market-sort" onClick={() => setSort({
              key, direction: sort?.key === key && sort.direction === 'ascending' ? 'descending' : 'ascending',
            })}>
              {label}{sort?.key === key
                ? <ArrowDown size={12} data-direction={sort.direction} aria-hidden="true" />
                : <ArrowDownUp size={12} aria-hidden="true" />}
            </button>
          </th>)}
        </tr></thead>
        <tbody>{rows.map(({ asset, price, range }) => <tr key={asset.symbol} data-current={asset.symbol === selected.symbol}
          onClick={() => select(asset)}>
          <td><FavoriteButton asset={asset} active={favorites.includes(asset.symbol)} onToggle={() => toggleFavorite(asset.symbol)} /></td>
          <th scope="row">
            <button type="button" className="event-picker-select" aria-current={asset.symbol === selected.symbol || undefined}
              aria-label={'选择 ' + asset.symbol + '/USD'}>
              <EventAssetIcon symbol={asset.symbol} />
              <span><strong>{asset.symbol}/USD</strong><small>{asset.name}</small></span>
            </button>
          </th>
          <td className="event-picker-price">{priceText(price)}</td>
          <td className="event-picker-rate">{range ? eventRateText(range[0]) + '–' + eventRateText(range[1]) : '—'}</td>
        </tr>)}</tbody>
      </table>
      {rows.length === 0 && <EmptyState variant="compact" icon={term ? SearchX : Star}
        title={term ? '未找到匹配的标的' : favoritesOnly ? '暂无自选合约' : '暂无开放标的'} />}
    </div>
  </section>;

  return <div className="events-market-select market-select">
    {selectedAvailable && <FavoriteButton asset={selected} active={favorites.includes(selected.symbol)}
      onToggle={() => toggleFavorite(selected.symbol)} />}
    <Popover content={content} trigger="click" placement="bottomLeft" align={{ offset: [-36, 6], overflow: { shiftX: true } }}
      arrow={false} open={open} destroyOnHidden
      classNames={{ root: 'market-popover event-market-popover' }}
      onOpenChange={next => {
        if (next) {
          setFavoritesOnly(false);
          setQuery('');
        }
        setOpen(next);
      }}
      afterOpenChange={shown => {
        if (shown && !matchMedia('(pointer: coarse)').matches) search.current?.focus({ preventScroll: true });
      }}>
      <Button ref={trigger} type="text" className="market-trigger" disabled={!assets.length}
        aria-label={'切换事件合约，当前 ' + selected.symbol + '/USD'} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open ? dialogId : undefined} onKeyDown={onEscape}>
        <EventAssetIcon symbol={selected.symbol} />
        <span className="market-name"><strong>{selected.symbol}<span> / USD</span></strong><small>{selected.name}</small></span>
        <ChevronDown size={15} />
      </Button>
    </Popover>
  </div>;
}
