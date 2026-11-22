import { useEffect, useState, type MouseEventHandler, type ReactNode } from 'react';
import { Alert, Button, Segmented, Table, Tag, type TableColumnsType } from 'antd';
import Decimal from 'decimal.js';
import { ArrowRight, ChevronLeft, ChevronRight, EyeOff, Timer, Wallet } from 'lucide-react';
import { assetText } from './account-center-data';
import { EmptyState } from './empty-state';
import { EventAssetIcon } from './event-asset-icon';
import {
  eventErrorText, eventOutcomes, eventPairSuffix, eventRequest, readEventHistory, type EventAccount, type EventHistoryItems, type EventHistoryView,
  type EventLedger, type EventOrder, type EventOrderTotals,
} from './event-contracts-api';
import { EventLedgerList, eventLedgerColumns, eventRecordTime } from './event-history';
import { useEventWalletSession, verifyEventWallet, walletNeedsVerification } from './event-wallet-session';
import { MobileRecord } from './mobile-terminal';
import type { FundingProvider } from './funding';
import { numberText, pollWhenVisible, priceText } from './market';
import type { Address, LiveMode } from './types';

type Props = {
  mobile?: boolean;
  mode: LiveMode;
  owner?: Address;
  getProvider: FundingProvider;
  onConnect: () => void;
  canConnect: boolean;
  hidden: boolean;
  revision: number;
  followPageLink: MouseEventHandler<HTMLElement>;
};

export default function AccountEvents({ mobile, mode, owner, getProvider, onConnect, canConnect, hidden, revision, followPageLink }: Props) {
  const [verified, setVerified] = useEventWalletSession(mode, owner);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string>();
  async function sign() {
    if (!owner || signing) return;
    setSigning(true);
    setError(undefined);
    try {
      await verifyEventWallet(mode, owner, getProvider);
      setVerified(true);
    } catch (error) {
      setError(error instanceof Error ? error.message : '钱包验证未完成，请重试。');
    } finally {
      setSigning(false);
    }
  }

  return <section className="account-events" aria-label="事件合约账户">
    <header className="account-events-heading">
      <div><h3>事件合约账户</h3><Tag>模拟 USDC</Tag></div>
      <Button href="/events" onClick={followPageLink} icon={<ArrowRight size={15} />} iconPlacement="end">前往事件交易</Button>
    </header>
    {hidden ? <EmptyState icon={EyeOff} title="资产数据已隐藏" />
      : !owner ? <EmptyState icon={Wallet} title="连接钱包后查看事件合约账户"
        action={<Button onClick={onConnect} disabled={!canConnect}>连接钱包</Button>} />
      : verified === undefined ? <EmptyState title="正在检查钱包验证" loading />
      : !verified ? <>
        {error && <Alert type="error" title={error} showIcon />}
        <EmptyState icon={Wallet} title="签名验证钱包后查看事件合约账户"
          action={<Button loading={signing} onClick={() => void sign()}>签名验证钱包</Button>} />
      </> : <EventAccountData mobile={mobile} owner={owner} revision={revision} setVerified={setVerified} />}
  </section>;
}

function EventAccountData({ mobile, owner, revision, setVerified }: { mobile?: boolean; owner: Address; revision: number; setVerified: (value: false) => void }) {
  const [account, setAccount] = useState<EventAccount>();
  const [totals, setTotals] = useState<EventOrderTotals>();
  const [balanceError, setBalanceError] = useState<string>();
  const [view, setView] = useState<EventHistoryView>('open');
  useEffect(() => pollWhenVisible(async signal => {
    try {
      const [balance, summary] = await Promise.all([
        eventRequest<EventAccount>('/account', { signal, owner }),
        eventRequest<EventOrderTotals>('/account/summary', { signal, owner }),
      ]);
      if (!signal.aborted) {
        setAccount(balance);
        setTotals(summary);
        setBalanceError(undefined);
      }
    } catch (error) {
      if (!signal.aborted) {
        if (walletNeedsVerification(error)) setVerified(false);
        else setBalanceError(eventErrorText(error));
      }
    }
    return 10000;
  }), [owner, revision, setVerified]);

  const resolved = totals ? totals.wins + totals.losses : 0;
  const options = [
    { value: 'open', label: account?.open ? '持仓 ' + account.open : '持仓' },
    { value: 'closed', label: '历史订单' },
    { value: 'ledger', label: '资金流水' },
  ] as const;
  return <>
    {balanceError && <Alert type="error" title={balanceError} showIcon />}
    <dl className="account-event-stats" aria-busy={!account && !balanceError}>
      <div><dt>平台模拟余额</dt><dd>{assetText(account?.funding)}</dd></div>
      <div><dt>事件可用余额</dt><dd>{assetText(account?.event)}</dd></div>
      <div><dt>冻结本金</dt><dd>{assetText(account?.frozen)}</dd></div>
      <div><dt>累计已结算盈亏</dt><dd>{totals ? <NetAmount value={new Decimal(totals.net)} /> : '—'}</dd></div>
      <div><dt title="盈利笔数 ÷ 盈亏订单笔数">胜率</dt><dd>{resolved && totals ? numberText(totals.wins * 100 / resolved, 1) + '%' : '—'}</dd></div>
    </dl>
    {account?.orderPaused && <Alert type="warning" showIcon title="该钱包已暂停开新单，已有订单继续结算。" />}
    <div className="account-event-records-toolbar">
      <Segmented aria-label="事件合约记录" options={[...options]} value={view} onChange={setView} />
    </div>
    <EventRecords mobile={mobile} key={view} owner={owner} revision={revision} view={view} setVerified={setVerified} />
  </>;
}

function NetAmount({ value }: { value: Decimal }) {
  return <span className={value.isZero() ? undefined : value.isNegative() ? 'negative' : 'positive'}>
    {value.isZero() ? '' : value.isNegative() ? '−' : '+'}{assetText(value.abs().toFixed())}
  </span>;
}

const orderColumns: TableColumnsType<EventOrder> = [
  { title: '订单', dataIndex: 'id', render: (id: string) => <span className="trade-number">#{id}</span> },
  { title: '标的', dataIndex: 'symbol', render: (symbol: string) => <span className="account-event-symbol">
    <EventAssetIcon symbol={symbol} />{symbol}{eventPairSuffix}
  </span> },
  { title: '方向', dataIndex: 'direction', render: (direction: string) => direction === 'up' ? '买涨' : '买跌' },
  { title: '本金', dataIndex: 'stake', align: 'right', className: 'trade-number', render: assetText },
  { title: '开仓价', dataIndex: 'entryPrice', align: 'right', className: 'trade-number', render: priceText },
];
const positionColumns: TableColumnsType<EventOrder> = [
  ...orderColumns,
  { title: '开仓时间', dataIndex: 'acceptedAt', render: eventRecordTime },
  { title: '到期时间', dataIndex: 'expiresAt', render: eventRecordTime },
  { title: '状态', key: 'status', render: () => <Tag>{eventOutcomes.open}</Tag> },
];
const settledColumns: TableColumnsType<EventOrder> = [
  ...orderColumns,
  { title: '到期价', dataIndex: 'closePrice', align: 'right', className: 'trade-number', render: priceText },
  { title: '净盈亏', key: 'net', align: 'right', className: 'trade-number',
    render: (_, order) => order.payout === undefined ? '—' : <NetAmount value={new Decimal(order.payout).minus(order.stake)} /> },
  { title: '结算时间', dataIndex: 'settledAt', render: (time?: string) => time ? eventRecordTime(time) : '—' },
  { title: '结果', key: 'outcome', render: (_, order) => <Tag color={
    order.outcome === 'win' ? 'success' : order.outcome === 'loss' ? 'error' : undefined}>{eventOutcomes[order.outcome]}</Tag> },
];
const emptyTitles = { open: '暂无事件持仓', closed: '暂无事件历史订单', ledger: '暂无模拟资金流水' };
const table = { size: 'small', className: 'account-table', pagination: false, rowKey: 'id', scroll: { x: 'max-content' } } as const;

function EventRecords({ mobile, owner, revision, view, setVerified }: {
  mobile?: boolean; owner: Address; revision: number; view: EventHistoryView; setVerified: (value: false) => void;
}) {
  const [pages, setPages] = useState(['']);
  const cursor = pages.at(-1) ?? '';
  const [result, setResult] = useState<{ cursor: string; data?: EventHistoryItems; error?: string }>();
  const current = result?.cursor === cursor ? result : undefined;
  const items = current?.data;
  useEffect(() => pollWhenVisible(async signal => {
    try {
      const data = await readEventHistory(view, cursor, owner, signal);
      if (!signal.aborted) setResult({ cursor, data });
    } catch (error) {
      if (!signal.aborted) {
        if (walletNeedsVerification(error)) setVerified(false);
        else setResult(previous => ({ cursor, data: previous?.cursor === cursor ? previous?.data : undefined, error: eventErrorText(error) }));
      }
    }
    return view === 'open' ? 5000 : 15000;
  }), [owner, cursor, view, revision, setVerified]);

  if (!current) return <EmptyState loading title="正在加载事件记录" variant="table" />;
  const empty = <EmptyState icon={Timer} title={emptyTitles[view]} variant="table" />;
  const next = items?.data.nextCursor;
  return <>
    {current.error && <Alert type="error" title={current.error} showIcon />}
    {mobile ? <>
      {items?.data.items.length === 0 && empty}
      {items?.kind === 'ledger' && items.data.items.length > 0 && <EventLedgerList entries={items.data.items} />}
      {items?.kind === 'orders' && <div className="phone-records">{items.data.items.map(order =>
        <MobileRecord key={order.id} title={order.symbol + eventPairSuffix} status={<Tag color={order.outcome === 'win' ? 'success'
          : order.outcome === 'loss' ? 'error' : undefined}>{eventOutcomes[order.outcome]}</Tag>}
          fields={[
            ['订单', '#' + order.id], ['方向', order.direction === 'up' ? '买涨' : '买跌'],
            ['本金', assetText(order.stake) + ' USDC'], ['开仓价', priceText(order.entryPrice)],
            ['开仓时间', eventRecordTime(order.acceptedAt)], ['到期时间', eventRecordTime(order.expiresAt)],
            ...(view === 'closed' ? [
              ['到期价', priceText(order.closePrice)],
              ['净盈亏', order.payout === undefined ? '—' : <NetAmount value={new Decimal(order.payout).minus(order.stake)} />],
              ['结算时间', order.settledAt ? eventRecordTime(order.settledAt) : '—'],
            ] satisfies [string, ReactNode][] : []),
          ]} />)}</div>}
    </> : <>
      {items?.kind === 'ledger' && <Table<EventLedger> {...table} columns={eventLedgerColumns}
        dataSource={items.data.items} locale={{ emptyText: empty }} />}
      {items?.kind === 'orders' && <Table<EventOrder> {...table} columns={view === 'open' ? positionColumns : settledColumns}
        dataSource={items.data.items} locale={{ emptyText: empty }} />}
    </>}
    {(next || pages.length > 1) && <div className="account-event-pagination">
      <span>第 {pages.length} 页</span>
      <Button disabled={pages.length < 2} onClick={() => setPages(previous => previous.slice(0, -1))}
        aria-label="上一页" icon={<ChevronLeft size={15} />} />
      <Button disabled={!next} onClick={() => { if (next) setPages(previous => [...previous, next]); }}
        aria-label="下一页" icon={<ChevronRight size={15} />} />
    </div>}
  </>;
}
