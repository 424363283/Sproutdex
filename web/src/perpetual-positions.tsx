import { Button } from 'antd';
import type { ReactNode } from 'react';
import Decimal from 'decimal.js';
import { ArrowDownRight, ArrowUpRight, ChartNoAxesCombined } from 'lucide-react';
import { marketBase, marketQuote, numberText, priceText } from './market';
import { MarketToken } from './market-token';
import type { Market, Position, SymbolName } from './types';
import './perpetual-positions.css';

export type PositionView = 'details' | 'table';

type Props = {
  positions: Position[];
  markets: Market[];
  mobile?: boolean;
  filterSymbol?: SymbolName;
  view?: PositionView;
  onClose?: (position: Position) => void;
  canClose: boolean;
};

type Row = {
  position: Position;
  symbol: string;
  quote?: string;
  dex?: string;
  long: boolean;
  pnl?: Decimal;
};

function readDecimal(value?: string) {
  return value?.trim() && Number.isFinite(Number(value)) ? new Decimal(value) : undefined;
}

function Pnl({ value, quote, percent }: { value?: Decimal; quote?: string; percent?: boolean }) {
  const rounded = (percent ? value?.times(100) : value)?.toDecimalPlaces(2);
  const tone = rounded?.gt(0) ? 'gain' : rounded?.lt(0) ? 'loss' : undefined;
  return <span className="position-pnl" data-tone={tone}>
    <strong>{tone === 'gain' && '+'}{numberText(rounded?.isZero() ? 0 : rounded?.toNumber())}{percent && rounded && '%'}</strong>
    {rounded && quote && <small> {quote}</small>}
  </span>;
}

function PositionMarket({ row, mobile, plain }: { row: Row; mobile?: boolean; plain?: boolean }) {
  const { symbol, quote, dex, long, position } = row;
  const DirectionIcon = long ? ArrowUpRight : ArrowDownRight;
  const leverage = position.leverage;
  return <div className="position-market" title={position.coin}>
    {!mobile && !plain && <MarketToken symbol={symbol} />}
    <div className="position-market-info">
      <div className="position-symbol">
        <strong>{symbol}</strong>
        {quote && <small> / {quote}</small>}
        {dex && <small className="position-dex"> {dex}</small>}
      </div>
      <div className="position-meta">
        <span className="position-side" data-side={long ? 'long' : 'short'}>
          {!plain && <DirectionIcon size={12} aria-hidden="true" />}{long ? '多仓' : '空仓'}
        </span>
        {leverage && <small>{leverage.type === 'cross' ? '全仓' : '逐仓'} {leverage.value}×</small>}
      </div>
    </div>
  </div>;
}

function PositionSummary({ rows, compact, filtered }: { rows: Row[]; compact?: boolean; filtered?: boolean }) {
  const long = rows.filter(row => row.long).length;
  const short = rows.length - long;
  const totals = new Map<string, Decimal>();
  for (const { quote, pnl } of rows) {
    if (!quote || !pnl) {
      totals.clear();
      break;
    }
    totals.set(quote, (totals.get(quote) ?? new Decimal(0)).plus(pnl));
  }

  return <div className="position-summary">
    <div className="position-summary-pnl">
      {!compact && <span className="position-summary-icon" aria-hidden="true"><ChartNoAxesCombined size={19} /></span>}
      <dl>
        <dt>{filtered ? '全部持仓盈亏' : '未实现盈亏合计'}</dt>
        <dd>{totals.size ? [...totals].map(([quote, value]) => <Pnl key={quote} value={value} quote={quote} />) : <Pnl />}</dd>
      </dl>
    </div>
    {!compact && <div className="position-mix">
      <div className="position-mix-labels">
        <span data-side="long">多仓 <b>{long}</b></span>
        <span data-side="short">空仓 <b>{short}</b></span>
      </div>
      <div className="position-mix-track" aria-hidden="true">
        <span style={{ width: (long / rows.length) * 100 + '%' }} />
      </div>
    </div>}
  </div>;
}

function PhonePosition({ row, action }: { row: Row; action: ReactNode }) {
  const { position } = row;
  return <article className="phone-position" data-direction={row.long ? 'long' : 'short'}>
    <header className="phone-position-head">
      <PositionMarket row={row} mobile />
      {action}
    </header>
    <dl className="phone-position-metrics">
      <div className="phone-position-result"><dt>未实现盈亏</dt><dd><Pnl value={row.pnl} quote={row.quote} /></dd></div>
      <div className="phone-position-result"><dt>回报率</dt><dd><Pnl value={readDecimal(position.returnOnEquity)} percent /></dd></div>
      <div><dt>持仓数量</dt><dd>{position.szi.replace(/^-/, '')} <small>{row.symbol}</small></dd></div>
      <div><dt>开仓价</dt><dd>{priceText(position.entryPx ?? undefined)}</dd></div>
      <div><dt>预估强平价</dt><dd>{priceText(position.liquidationPx ?? undefined)}</dd></div>
    </dl>
  </article>;
}

function QuoteAmount({ value, quote }: { value?: string; quote?: string }) {
  const amount = numberText(value);
  return <>{amount}{amount !== '—' && quote && <small> {quote}</small>}</>;
}

function PositionDetails({ row, action }: { row: Row; action: ReactNode }) {
  const { position, quote, symbol } = row;
  return <article className="position-details">
    <header><PositionMarket row={row} plain />{action}</header>
    <div className="position-details-body">
      <dl className="position-details-result">
        <dt>未实现盈亏</dt>
        <dd><Pnl value={row.pnl} quote={quote} />
          <span className="position-return"><span className="sr-only">回报率 </span>
            <Pnl value={readDecimal(position.returnOnEquity)} percent />
          </span>
        </dd>
      </dl>
      <dl className="position-details-metrics">
        <div><dt>持仓数量</dt><dd>{position.szi.replace(/^-/, '')} <small>{symbol}</small></dd></div>
        <div><dt>仓位价值</dt><dd><QuoteAmount value={position.positionValue} quote={quote} /></dd></div>
        <div><dt>保证金</dt><dd><QuoteAmount value={position.marginUsed} quote={quote} /></dd></div>
        <div><dt>开仓均价</dt><dd>{priceText(position.entryPx ?? undefined)}</dd></div>
        <div><dt>预估强平价</dt><dd>{priceText(position.liquidationPx ?? undefined)}</dd></div>
      </dl>
    </div>
  </article>;
}

export function PerpetualPositions({ positions, markets, mobile, filterSymbol, view = 'details', onClose, canClose }: Props) {
  const desktopTrade = !mobile && Boolean(onClose);
  const marketBySymbol = new Map(markets.map(market => [market.symbol, market]));
  const rows = positions.map((position): Row => {
    const market = marketBySymbol.get(position.coin);
    return {
      position, symbol: market ? marketBase(market) : position.coin, quote: market && marketQuote(market), dex: market?.dex,
      long: Number(position.szi) > 0, pnl: readDecimal(position.unrealizedPnl),
    };
  });
  const filtered = desktopTrade && Boolean(filterSymbol);
  const visible = filtered ? rows.filter(row => row.position.coin === filterSymbol) : rows;

  function closeButton(row: Row) {
    return onClose && <Button className="position-close" disabled={!canClose || !marketBySymbol.has(row.position.coin)}
      title="将该持仓带入只减仓表单" onClick={() => onClose(row.position)}>平仓</Button>;
  }

  let content: ReactNode;
  if (mobile) {
    content = <div className="phone-position-list">
      {rows.map(row => <PhonePosition key={row.position.coin} row={row} action={closeButton(row)} />)}
    </div>;
  } else if (!visible.length) {
    content = <p className="position-filter-empty" role="status">当前合约暂无持仓</p>;
  } else if (desktopTrade && view === 'details') {
    content = <div className="position-details-list">
      {visible.map(row => <PositionDetails key={row.position.coin} row={row} action={closeButton(row)} />)}
    </div>;
  } else {
    content = <div className="position-table-scroll">
      <table className="position-table" data-trading={desktopTrade || undefined}>
        <thead><tr>
          <th scope="col">合约</th><th scope="col">持仓数量</th><th scope="col">开仓均价</th>
          {desktopTrade && <><th scope="col">预估强平价</th><th scope="col">保证金</th></>}
          <th scope="col">{desktopTrade ? '未实现盈亏 / 回报率' : '未实现盈亏'}</th>
          {onClose && <th scope="col">操作</th>}
        </tr></thead>
        <tbody>{visible.map(row => <tr key={row.position.coin}>
          <th scope="row"><PositionMarket row={row} plain={desktopTrade} /></th>
          <td>{row.position.szi.replace(/^-/, '')} <small>{row.symbol}</small></td>
          <td>{priceText(row.position.entryPx ?? undefined)}</td>
          {desktopTrade && <><td>{priceText(row.position.liquidationPx ?? undefined)}</td>
            <td><QuoteAmount value={row.position.marginUsed} quote={row.quote} /></td></>}
          <td><Pnl value={row.pnl} quote={row.quote} />
            {desktopTrade && <div className="position-table-return"><Pnl value={readDecimal(row.position.returnOnEquity)} percent /></div>}
          </td>
          {onClose && <td>{closeButton(row)}</td>}
        </tr>)}</tbody>
      </table>
    </div>;
  }

  const summary = <PositionSummary rows={rows} compact={mobile || desktopTrade} filtered={filtered} />;
  return <section className="perpetual-positions" data-mobile={mobile || undefined}
    data-trading={desktopTrade || undefined} aria-label="永续合约持仓">
    {!desktopTrade && summary}
    {content}
    {desktopTrade && summary}
  </section>;
}
