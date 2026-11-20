import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Input, InputNumber, Select, Switch, Table, Tag } from 'antd';
import { Timer } from 'lucide-react';
import { eventOutcomes, eventProfitBps, type EventMarket, type EventMarkets, type EventOrder, type EventPolicy } from '../../web/src/event-contracts-api';
import { errorText, readEventState, submit, type Staff } from './api';
import { Identifier, Results, Search, Time, Toolbar, listEmpty, useList } from './lists';

type State = EventMarkets & { reserve: string; reserved: string; open: number };

export default function EventsPage({ staff }: { staff: Staff }) {
  const [state, setState] = useState<State>();
  const [draft, setDraft] = useState<EventPolicy>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<number>();
  const [publishing, setPublishing] = useState(false);
  const [inspect, setInspect] = useState<EventOrder>();
  const list = useList<EventOrder>('/events/orders', { q: '', status: '' });
  const canPublish = staff.role !== 'support';

  useEffect(() => {
    const controller = new AbortController();
    void readEventState<State>(controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setState(value);
        setDraft({ revision: value.revision, enabled: value.enabled, maxOpen: value.maxOpen, markets: value.markets });
        setError(undefined);
      }
    }).catch(problem => { if (!controller.signal.aborted) setError(errorText(problem)); });
    return () => controller.abort();
  }, [refresh]);

  function patchMarket(market: EventMarket, patch: Partial<EventMarket>) {
    setDraft(previous => previous && {
      ...previous, markets: previous.markets.map(item => item.symbol === market.symbol && item.seconds === market.seconds
        ? { ...item, ...patch } : item),
    });
  }

  async function publish() {
    if (!draft || publishing) return;
    setPublishing(true);
    setError(undefined);
    setSaved(undefined);
    try {
      const result = await submit<EventPolicy>('/events/rules', staff.csrfToken, {
        baseRevision: draft.revision, enabled: draft.enabled, maxOpen: draft.maxOpen, markets: draft.markets,
      });
      setDraft(result);
      setSaved(result.revision);
      setRefresh(value => value + 1);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setPublishing(false);
    }
  }

  return <>
    <div className="funding-summary">
      <dl>
        <div><dt>可用赔付储备</dt><dd className="amount">{state?.reserve ?? '—'} <small>模拟 USDC</small></dd></div>
        <div><dt>预留赔付</dt><dd className="amount">{state?.reserved ?? '—'} <small>模拟 USDC</small></dd></div>
        <div><dt>未结算订单</dt><dd className="amount">{state?.open ?? '—'}</dd></div>
      </dl>
    </div>

    <section className="data-card event-rules-card" aria-label="事件合约规则">
      <Toolbar refresh={() => setRefresh(value => value + 1)} loading={publishing} actions={canPublish &&
        <Button type="primary" loading={publishing} disabled={!draft} onClick={() => void publish()}>发布规则</Button>}>
        <Tag color="blue">模拟 USDC</Tag>
        <span>规则版本 {draft?.revision ?? '—'}</span>
        {draft && <>
          <label>开放新单 <Switch aria-label="开放新单" checked={draft.enabled} disabled={!canPublish || publishing}
            onChange={enabled => setDraft({ ...draft, enabled })} /></label>
          <label>每用户未结算上限 <InputNumber aria-label="每用户未结算上限" min={1} max={100} precision={0}
            value={draft.maxOpen} disabled={!canPublish || publishing}
            onChange={maxOpen => { if (maxOpen !== null) setDraft({ ...draft, maxOpen }); }} /></label>
        </>}
      </Toolbar>
      {error && <Alert className="list-error" type="error" title={error} showIcon />}
      {saved && <Alert className="list-error" type="success" title={'规则版本 ' + saved + ' 已发布'} showIcon />}
      <Table<EventMarket> rowKey={row => row.symbol + row.seconds} dataSource={draft?.markets ?? []}
        pagination={false} size="small" loading={!draft && !error} scroll={{ x: 830 }} columns={[
          { title: '币种', dataIndex: 'symbol', width: 74 },
          { title: '期限', key: 'seconds', width: 80, render: (_, market) => market.seconds / 60 + ' 分钟' },
          { title: '开放', key: 'enabled', width: 85, render: (_, market) => <Switch
            aria-label={market.symbol + market.seconds / 60 + ' 分钟开放'} checked={market.enabled} disabled={!canPublish || publishing}
            onChange={enabled => patchMarket(market, { enabled })} /> },
          ...(['up', 'down'] as const).map(direction => ({
            title: (direction === 'up' ? '买涨' : '买跌') + '赔付率（%）', key: direction, width: 145,
            render: (_: unknown, market: EventMarket) => <InputNumber
              aria-label={market.symbol + market.seconds / 60 + ' 分钟' + (direction === 'up' ? '买涨' : '买跌') + '赔付率'}
              min={0.01} max={100} precision={2} value={eventProfitBps(market, direction) / 100} disabled={!canPublish || publishing}
              onChange={value => {
                if (value !== null) patchMarket(market, { [direction === 'up' ? 'upProfitBps' : 'downProfitBps']: Math.round(value * 100) });
              }} />,
          })),
          { title: '单笔最低', key: 'min', width: 140, render: (_, market) => <Input
            aria-label={market.symbol + market.seconds / 60 + ' 分钟单笔最低'} inputMode="decimal"
            value={market.minAmount} disabled={!canPublish || publishing} onChange={e => patchMarket(market, { minAmount: e.target.value })} /> },
          { title: '单笔最高', key: 'max', width: 140, render: (_, market) => <Input
            aria-label={market.symbol + market.seconds / 60 + ' 分钟单笔最高'} inputMode="decimal"
            value={market.maxAmount} disabled={!canPublish || publishing} onChange={e => patchMarket(market, { maxAmount: e.target.value })} /> },
        ]} />
    </section>

    <section className="data-card" aria-label="事件合约订单">
      <Toolbar refresh={list.refresh} loading={list.loading}>
        <Search placeholder="按订单编号或钱包地址查询" onSearch={query => list.setFilter('q', query.replace(/^#/, ''))} />
        <Select aria-label="结算状态" value={list.filters.status} onChange={status => list.setFilter('status', status)}
          options={[{ label: '全部订单', value: '' }, { label: '未结算', value: 'open' }, { label: '已结算', value: 'closed' }]} />
      </Toolbar>
      <Results list={list}>
        <Table<EventOrder> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
          locale={{ emptyText: listEmpty(list, '暂无事件订单', Timer) }} scroll={{ x: 810 }} columns={[
            { title: '订单', dataIndex: 'id', width: 78 },
            { title: '钱包', key: 'wallet', render: (_, order) => <Identifier value={order.address} /> },
            { title: '方向', key: 'direction', width: 110, render: (_, order) => order.symbol + (order.direction === 'up' ? ' 买涨' : ' 买跌') },
            { title: '本金', dataIndex: 'stake', width: 94 },
            { title: '到期时间', key: 'expires', width: 160, render: (_, order) => <Time value={order.expiresAt} /> },
            { title: '结果', key: 'result', width: 110, render: (_, order) => <Tag>{eventOutcomes[order.outcome]}</Tag> },
            { title: '操作', key: 'actions', width: 96,
              render: (_, order) => <Button type="link" onClick={() => setInspect(order)}>查看证据</Button> },
          ]} />
      </Results>
    </section>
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
