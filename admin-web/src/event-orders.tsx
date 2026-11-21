import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Input, Segmented, Select, Table, Tabs, Tag } from 'antd';
import { Timer, UsersRound } from 'lucide-react';
import { eventOutcomes, type EventOrder } from '../../web/src/event-contracts-api';
import { errorText, readEventOrderSummary, type EventOrderSummary, type EventOrderTotals, type EventOrderWallet } from './api';
import { EventPlatformChart, NetAmount } from './event-platform-pnl';
import { Identifier, Results, Time, Toolbar, listEmpty, useList } from './lists';

const periods = [
  { label: '全部时间', value: '' }, { label: '按日', value: 'day' },
  { label: '按周', value: 'week' }, { label: '按月', value: 'month' },
];
const statuses = [{ label: '全部订单', value: '' }, { label: '未结算', value: 'open' }, { label: '已结算', value: 'closed' }];
const todayInChina = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

function winRate(totals: EventOrderTotals) {
  const resolved = totals.wins + totals.losses;
  return resolved ? (totals.wins / resolved * 100).toFixed(1) + '%' : '—';
}

export default function EventOrdersPage({ initialQuery }: { initialQuery: string }) {
  const [filters, setFilters] = useState({ q: initialQuery, period: '', date: '', status: '' });
  const [search, setSearch] = useState(initialQuery);
  const [view, setView] = useState('orders');
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ scope: string; data?: EventOrderSummary; error?: string }>();
  const scope = JSON.stringify([filters, revision]);
  const summary = result?.scope === scope ? result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void readEventOrderSummary(filters, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ scope, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ scope, error: errorText(error) });
    });
    return () => controller.abort();
  }, [filters, scope]);

  function findOrders(query: string) {
    const q = query.trim().replace(/^#/, '');
    setSearch(q);
    setFilters(previous => ({ ...previous, q }));
  }

  function followWallet(address: string) {
    findOrders(address);
    setView('orders');
  }

  const data = summary?.data;
  const range = data?.from && data.through ? data.from === data.through ? data.from : data.from + ' 至 ' + data.through : undefined;
  const counts = [
    ['订单笔数', data?.orders], ['参与钱包', data?.wallets], ['未结算', data?.open],
  ] as const;
  return <div className="event-report">
    <EventPlatformChart revision={revision} />
    <section className="data-card" aria-label="事件订单统计">
      <Toolbar loading={!summary} refresh={() => setRevision(value => value + 1)}>
        <Segmented aria-label="统计周期" options={periods} value={filters.period}
          onChange={period => setFilters(previous => ({ ...previous, period, date: period ? previous.date || todayInChina() : '' }))} />
        {filters.period && <Input className="event-report-date" type="date" aria-label="选择统计日期" value={filters.date}
          onChange={event => setFilters(previous => ({ ...previous, date: event.target.value }))} />}
        <Input.Search className="list-search" aria-label="订单编号或钱包地址" placeholder="按订单编号或钱包地址查询"
          value={search} maxLength={128} allowClear onChange={event => setSearch(event.target.value)} onSearch={findOrders} />
        <Select aria-label="结算状态" virtual={false} value={filters.status} options={statuses}
          onChange={status => setFilters(previous => ({ ...previous, status }))} />
      </Toolbar>
      {summary?.error && <Alert type="error" showIcon title={summary.error} className="list-error" />}
      <div className="event-report-scope">
        <span>{range || (filters.period ? '—' : '全部时间')} · 按受理时间（UTC+8）</span>
        <Tag color="blue">模拟 USDC</Tag>
      </div>
      <dl className="event-report-metrics" aria-busy={!summary}>
        {counts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value?.toLocaleString() ?? '—'}</dd></div>)}
        <div><dt title="盈利笔数 ÷（盈利笔数 + 亏损笔数）">胜率</dt><dd>{data ? winRate(data) : '—'}</dd></div>
        <div><dt>下单本金</dt><dd>{data?.staked ?? '—'}</dd></div>
        <div><dt title="已结算订单的到账金额减去本金">用户已结算净盈亏</dt><dd>{data ? <NetAmount value={data.net} /> : '—'}</dd></div>
      </dl>
    </section>
    <section className="data-card event-report-list" aria-label="订单与钱包列表">
      <Tabs activeKey={view} onChange={setView} items={[
        { key: 'orders', label: '订单明细', children: view === 'orders' && <OrderList key={scope} filters={filters} onWallet={followWallet} /> },
        { key: 'wallets', label: '按钱包统计', children: view === 'wallets' && <WalletList key={scope} filters={filters} onWallet={followWallet} /> },
      ]} />
    </section>
  </div>;
}

type ListProps = { filters: { q: string; period: string; date: string; status: string }; onWallet: (wallet: string) => void };

function WalletList({ filters, onWallet }: ListProps) {
  const list = useList<EventOrderWallet>('/events/orders/wallets', filters);
  return <Results list={list}>
    <Table<EventOrderWallet> rowKey="address" dataSource={list.items} pagination={false} loading={list.loading}
      locale={{ emptyText: listEmpty(list, '暂无参与钱包', UsersRound) }} scroll={{ x: 910 }} columns={[
        { title: '钱包', dataIndex: 'address', width: 190, render: (address: string) => <Identifier value={address} /> },
        { title: '订单笔数', dataIndex: 'orders', align: 'right', width: 90 },
        { title: '未结算', dataIndex: 'open', align: 'right', width: 76 },
        { title: '盈利 / 亏损', key: 'results', width: 98, align: 'right', render: (_, row) => `${row.wins} / ${row.losses}` },
        { title: '平局 / 退款', key: 'refunds', width: 98, align: 'right', render: (_, row) => `${row.ties} / ${row.voids}` },
        { title: '胜率', key: 'winRate', width: 74, align: 'right', render: (_, row) => winRate(row) },
        { title: '下单本金', dataIndex: 'staked', className: 'amount', align: 'right', width: 110 },
        { title: '已结算净盈亏', dataIndex: 'net', width: 118, align: 'right', render: (net: string) => <NetAmount value={net} /> },
        { title: '操作', key: 'actions', width: 95,
          render: (_, row) => <Button type="link" onClick={() => onWallet(row.address)}>查看订单</Button> },
      ]} />
  </Results>;
}

function OrderList({ filters, onWallet }: ListProps) {
  const [inspect, setInspect] = useState<EventOrder>();
  const list = useList<EventOrder>('/events/orders', filters);
  return <>
    <Results list={list}>
      <Table<EventOrder> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无事件订单', Timer) }} scroll={{ x: 1030 }} columns={[
          { title: '订单', dataIndex: 'id', width: 78 },
          { title: '钱包', key: 'wallet', width: 185, render: (_, { address }) => <div className="event-report-wallet">
            <Identifier value={address} />
            {address && filters.q.toLowerCase() !== address.toLowerCase() &&
              <Button type="link" size="small" onClick={() => onWallet(address)}>筛选此钱包</Button>}
          </div> },
          { title: '方向', key: 'direction', width: 115, render: (_, row) => row.symbol + (row.direction === 'up' ? ' 买涨' : ' 买跌') },
          { title: '本金', dataIndex: 'stake', className: 'amount', width: 94, align: 'right' },
          { title: '到账', key: 'payout', className: 'amount', width: 94, align: 'right', render: (_, row) => row.payout ?? '—' },
          { title: '受理时间', key: 'accepted', width: 148, render: (_, row) => <Time value={row.acceptedAt} /> },
          { title: '到期时间', key: 'expires', width: 148, render: (_, row) => <Time value={row.expiresAt} /> },
          { title: '结果', key: 'result', width: 112, render: (_, row) => <Tag>{eventOutcomes[row.outcome]}</Tag> },
          { title: '操作', key: 'actions', width: 95,
            render: (_, row) => <Button type="link" onClick={() => setInspect(row)}>查看证据</Button> },
        ]} />
    </Results>
    {inspect && <Drawer title={'事件订单 #' + inspect.id} open onClose={() => setInspect(undefined)}>
      <Descriptions column={1} className="detail-descriptions" items={[
        { label: '钱包', children: <Identifier value={inspect.address} full /> },
        { label: '结果', children: eventOutcomes[inspect.outcome] },
        { label: '行情来源', children: 'Hyperliquid 主网预言机' },
        { label: '规则版本', children: inspect.revision },
        { label: '本金', children: inspect.stake + ' 模拟 USDC' },
        { label: '净赔付率', children: inspect.profitBps / 100 + '%' },
        { label: '入场价', children: inspect.entryPrice },
        { label: '入场采样', children: <Time value={inspect.entryObservedAt} seconds /> },
        { label: '受理时间', children: <Time value={inspect.acceptedAt} seconds /> },
        { label: '到期时间', children: <Time value={inspect.expiresAt} seconds /> },
        { label: '到期价', children: inspect.closePrice ?? '—' },
        { label: '到期采样', children: <Time value={inspect.closeObservedAt} seconds /> },
        { label: '到期后采样', children: <Time value={inspect.nextObservedAt} seconds /> },
        { label: '结算时间', children: <Time value={inspect.settledAt} seconds /> },
        { label: '到账金额', children: inspect.payout === undefined ? '—' : inspect.payout + ' 模拟 USDC' },
        ...(inspect.reason ? [{ label: '退款原因', children: '到期行情证据不足' }] : []),
      ]} />
    </Drawer>}
  </>;
}
