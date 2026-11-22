import { Button, Tabs, Typography, type TableColumnsType } from 'antd';
import Decimal from 'decimal.js';
import { ArrowDownRight, ArrowRight, ArrowUpRight, ChevronDown, FileClock, Layers3, ScanLine, Timer, Wallet } from 'lucide-react';
import { EmptyState } from './empty-state';
import { EventAssetIcon } from './event-asset-icon';
import {
  eventCountdown, eventOutcomes, eventPairSuffix, type EventHistoryItems, type EventHistoryView, type EventLedger, type EventMarkets, type EventOrder, type EventQuote,
} from './event-contracts-api';
import { priceText } from './market';

const tabs = [
  { key: 'open', label: '持仓', empty: '暂无持仓', icon: Layers3 },
  { key: 'closed', label: '历史订单', empty: '暂无历史订单', icon: FileClock },
  { key: 'ledger', label: '资金流水', empty: '暂无资金流水', icon: Wallet },
] as const;
const ledgerKinds: Record<string, string> = { credit: '模拟充值', to_event: '转入事件账户', to_funding: '划回资金账户', order: '下单冻结', settlement: '订单结算',
  cash_deposit: 'HyperCore 充值', cash_withdrawal: '提现冻结', cash_payment: '提现到账', cash_release: '提现退回', partner_credit: '代理佣金',
};
const accounts: Record<string, string> = { funding: '平台资金', event: '事件可用', frozen: '冻结本金', issuance: '模拟发放', chain_clearing: 'HyperCore 托管', withdrawing: '待提现', reserve: '平台储备', reserved: '预留赔付', partner_locked: '推广预算' };
const dates = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium' });
const times = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', timeStyle: 'medium' });
const shortDates = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const eventRecordTime = (value: string) => dates.format(new Date(value));
const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const usdc = (value: string) => <>{money.format(Number(value))} <small className="muted">USDC</small></>;

export const eventLedgerColumns: TableColumnsType<EventLedger> = [
  { title: '时间', key: 'createdAt', className: 'trade-number', render: (_, entry) => eventRecordTime(entry.createdAt) },
  { title: '类型', key: 'kind', render: (_, entry) => ledgerKinds[entry.kind] ?? entry.kind },
  { title: '关联订单', key: 'orderId', render: (_, entry) => entry.orderId ? '#' + entry.orderId : '—' },
  { title: '资金变动', key: 'postings', render: (_, entry) => entry.postings.map((posting, index) => <div key={index}>
    {accounts[posting.from] ?? posting.from} → {accounts[posting.to] ?? posting.to}
    {' · '}<span className="trade-number">{posting.amount} USDC</span>
  </div>) },
];

export function EventLedgerList({ entries }: { entries: EventLedger[] }) {
  return <ul className="event-ledger-list" aria-label="资金流水明细">
    {entries.map(entry => <li key={entry.id} className="event-ledger-entry">
      <header>
        <div><strong>{ledgerKinds[entry.kind] ?? entry.kind}</strong>
          {entry.orderId && <OrderId id={entry.orderId} />}
        </div>
        <time dateTime={entry.createdAt}>{eventRecordTime(entry.createdAt)}</time>
      </header>
      <ul className="event-ledger-postings" aria-label="资金变动">
        {entry.postings.map((posting, index) => <li key={index}>
          <span>{accounts[posting.from] ?? posting.from} → {accounts[posting.to] ?? posting.to}</span>
          <strong>{usdc(posting.amount)}</strong>
        </li>)}
      </ul>
    </li>)}
  </ul>;
}

type Props = {
  view: EventHistoryView;
  items?: EventHistoryItems;
  cursor: string;
  now: number;
  openCount?: number;
  quotes?: EventMarkets['quotes'];
  selectedOrderId?: string;
  connected: boolean;
  verified: boolean;
  signing: boolean;
  error?: string;
  onAccess: () => void;
  onNavigate: (view: EventHistoryView, cursor?: string) => void;
  onLocate: (order: EventOrder) => void;
};

export function EventHistory({
  view, items, cursor, now, openCount, quotes, selectedOrderId, connected, verified, signing, error, onAccess, onNavigate, onLocate,
}: Props) {
  const tab = tabs.find(item => item.key === view)!;
  const accessLabel = connected ? '签名验证钱包' : '连接钱包';
  const orders = verified && items?.kind === 'orders' ? items.data.items : [];
  const empty = !verified
    ? <EmptyState variant="table" className="events-records-empty" icon={Wallet} title={accessLabel + '后查看' + tab.label}
      action={<Button className="trade-action" loading={signing} onClick={onAccess}>{accessLabel}</Button>} />
    : <EmptyState variant="table" className="events-records-empty" icon={tab.icon}
      title={error || (items ? tab.empty : '正在加载' + tab.label)} loading={!error && !items} />;

  let content;
  if (view === 'open') {
    content = orders.length ? <ul className="event-positions" aria-label="事件持仓">
      {orders.map(order => <PositionCard key={order.id} order={order} quote={quotes?.[order.symbol]} now={now}
        selected={selectedOrderId === order.id} onLocate={onLocate} />)}
    </ul> : empty;
  } else if (view === 'ledger') {
    content = verified && items?.kind === 'ledger' && items.data.items.length
      ? <EventLedgerList entries={items.data.items} /> : empty;
  } else {
    content = orders.length ? <ul className="event-settlements" aria-label="历史订单列表">
      {orders.map(order => <SettlementCard key={order.id} order={order}
        selected={selectedOrderId === order.id} onLocate={onLocate} />)}
    </ul> : empty;
  }

  return <section id="event-history" className="panel history-panel events-history" tabIndex={-1} aria-label="事件订单和资金流水">
    <Tabs activeKey={view} onChange={key => onNavigate(key as EventHistoryView)} tabBarGutter={4}
      className="view-tabs portfolio-tabs"
      items={tabs.map(({ key, label, icon: Icon }) => ({
        key,
        label: <span className="portfolio-tab"><Icon size={14} aria-hidden />{label}{key === 'open' && openCount !== undefined &&
          <span className="portfolio-tab-count">{openCount}</span>}</span>,
        children: key !== view ? null : <>
          {content}
          {verified && (cursor || items?.data.nextCursor) && <div className="events-history-pagination">
            {cursor && <Button onClick={() => onNavigate(view)}>回到最新</Button>}
            {items?.data.nextCursor && <Button onClick={() => onNavigate(view, items.data.nextCursor)}>下一页</Button>}
          </div>}
        </>,
      }))} />
  </section>;
}

function OrderId({ id }: { id: string }) {
  return <Typography.Text className="trade-number event-order-id" title={id}
    copyable={{ text: id, tooltips: ['复制订单 ID', '已复制'] }}>
    {'#' + (id.length > 13 ? id.slice(0, 5) + '…' + id.slice(-4) : id)}
  </Typography.Text>;
}

function PositionCard({ order, quote, now, selected, onLocate }: {
  order: EventOrder; quote?: EventQuote; now: number; selected: boolean; onLocate: (order: EventOrder) => void;
}) {
  const expires = Date.parse(order.expiresAt);
  const left = Math.max(0, expires - now);
  const duration = expires - Date.parse(order.acceptedAt);
  const remaining = duration > 0 ? Math.min(1, left / duration) : 0;
  const fresh = quote && now - Date.parse(quote.observedAt) <= 5000;
  const move = fresh ? new Decimal(quote.price).minus(order.entryPrice) : undefined;
  const percent = move?.div(order.entryPrice).times(100);
  const upside = order.direction === 'up';
  const ahead = left > 0 && move && !move.isZero() ? move.isPositive() === upside : undefined;
  const Direction = upside ? ArrowUpRight : ArrowDownRight;

  return <li className="event-position" data-side={order.direction} data-ahead={ahead} data-selected={selected || undefined}>
    <article className="event-position-content" aria-label={order.symbol + eventPairSuffix + ' 持仓 #' + order.id}>
      <header className="event-position-identity">
        <div className="event-position-market-heading">
          <EventAssetIcon symbol={order.symbol} />
          <h3>{order.symbol}<span>{eventPairSuffix}</span></h3>
          <span className="event-position-side"><Direction size={13} aria-hidden />{upside ? '买涨' : '买跌'}</span>
        </div>
        <div className="event-position-meta">
          <span><time dateTime={order.acceptedAt} title={'开仓时间 ' + eventRecordTime(order.acceptedAt)}>{times.format(new Date(order.acceptedAt))}</time> 开仓</span>
          <OrderId id={order.id} />
        </div>
      </header>
      <div className="event-position-quotes">
        <dl>
          <div><dt>开仓价</dt><dd>{priceText(order.entryPrice)}</dd></div>
          <div><dt>预言机价</dt><dd>{priceText(quote?.price)}</dd></div>
        </dl>
        {left > 0 && <div className="event-position-mark" aria-label="相对开仓价">
          {percent && <strong>{percent.isPositive() && !percent.isZero() ? '+' : ''}{percent.toFixed(3)}%</strong>}
          <span>{ahead === undefined ? percent ? '当前持平' : quote ? '行情延迟' : '等待报价'
            : ahead ? '当前领先' : '当前落后'}</span>
        </div>}
      </div>
      <dl className="event-position-values">
        <div><dt>本金</dt><dd>{usdc(order.stake)}</dd></div>
        <div><dt title="猜对时的净盈利">预估盈利</dt><dd className="event-position-profit">+{usdc(order.profit)}</dd></div>
        <div><dt>回报率</dt><dd className="positive">{(order.profitBps / 100).toFixed(2).replace(/0$/, '')}%</dd></div>
      </dl>
      <div className="event-position-expiry" data-state={left === 0 ? 'settling' : left <= 10_000 ? 'urgent' : undefined}>
        <span><Timer size={13} aria-hidden />距到期</span>
        <strong>{eventCountdown(order.expiresAt, now)}</strong>
        <div className="event-position-progress" aria-hidden="true"><i style={{ transform: 'scaleX(' + remaining + ')' }} /></div>
      </div>
      <Button className="event-position-locate" icon={<ScanLine size={14} aria-hidden />}
        aria-label={'在图表上查看订单 #' + order.id} aria-current={selected || undefined} onClick={() => onLocate(order)}>
        {selected ? '已定位' : '定位图表'}
      </Button>
    </article>
  </li>;
}

function SettlementCard({ order, selected, onLocate }: {
  order: EventOrder; selected: boolean; onLocate: (order: EventOrder) => void;
}) {
  const settlementTime = order.settledAt ?? order.expiresAt;
  const net = order.payout === undefined ? undefined : new Decimal(order.payout).minus(order.stake);
  const prefix = net?.gt(0) ? '+' : '';
  return <li className="event-settlement" data-result={order.outcome}>
    <details>
      <summary className="event-settlement-summary">
        <span className="event-settlement-market">
          <EventAssetIcon symbol={order.symbol} />
          <span>
            <strong>{order.symbol}{eventPairSuffix}</strong>
            <span className="event-settlement-meta">
              <span className={order.direction === 'up' ? 'positive' : 'negative'}>{order.direction === 'up' ? '买涨' : '买跌'}</span>
              <time dateTime={settlementTime} title={eventRecordTime(settlementTime)}>{shortDates.format(new Date(settlementTime))}</time>
            </span>
          </span>
        </span>
        <span className="event-settlement-prices">
          <span><small>开仓价</small><strong>{priceText(order.entryPrice)}</strong></span>
          <ArrowRight size={14} aria-hidden />
          <span><small>到期价</small><strong>{priceText(order.closePrice)}</strong></span>
        </span>
        <span className="event-settlement-result">
          <span className="event-settlement-verdict">{eventOutcomes[order.outcome]}</span>
          <span className="event-settlement-net"><small>净盈亏 </small><strong>{net ? <>{prefix}{usdc(net.toFixed())}</> : '—'}</strong></span>
        </span>
        <ChevronDown className="event-settlement-expand" size={17} aria-hidden />
      </summary>
      <div className="event-settlement-details">
        <div className="event-settlement-breakdown">
          <section>
            <h4>开仓</h4>
            <dl>
              <div><dt>开仓时间</dt><dd>{eventRecordTime(order.acceptedAt)}</dd></div>
              <div><dt>开仓报价时间</dt><dd>{eventRecordTime(order.entryObservedAt)}</dd></div>
              <div><dt>本金</dt><dd>{usdc(order.stake)}</dd></div>
            </dl>
          </section>
          <section>
            <h4>到期</h4>
            <dl>
              <div><dt>到期时间</dt><dd>{eventRecordTime(order.expiresAt)}</dd></div>
              <div><dt>到期报价时间</dt><dd>{order.closeObservedAt ? eventRecordTime(order.closeObservedAt) : '—'}</dd></div>
            </dl>
          </section>
          <section>
            <h4>结算</h4>
            <dl>
              <div><dt>结算时间</dt><dd>{order.settledAt ? eventRecordTime(order.settledAt) : '—'}</dd></div>
              <div><dt>净赔付率</dt><dd>{order.profitBps / 100}%</dd></div>
              <div><dt>结算到账</dt><dd>{order.payout === undefined ? '—' : usdc(order.payout)}</dd></div>
            </dl>
          </section>
        </div>
        {order.reason === 'missing_expiry_evidence' && <p>到期附近缺少有效报价，本金已退回。</p>}
        <footer>
          <span>订单 ID <OrderId id={order.id} /></span>
          <Button className="trade-action" icon={<ScanLine size={14} aria-hidden />}
            aria-current={selected || undefined} onClick={() => onLocate(order)}>{selected ? '正在回看' : '回看图表'}</Button>
        </footer>
      </div>
    </details>
  </li>;
}
