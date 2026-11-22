import { useEffect, useState } from 'react';
import { Alert, Button, Input, InputNumber, Select, Switch, Table, Tag } from 'antd';
import {
  eventAssetEnabled, eventAssetLabel, eventDurations, eventProfitBps, legacyEventAssets, type EventAsset,
  type EventMarket, type EventMarkets, type EventPolicy, type EventSymbol,
} from '../../web/src/event-contracts-api';
import { errorText, readEventState, submit, type Staff } from './api';
import { Toolbar } from './lists';

type PayoutSchedule = Record<number, { maxBps?: number; defaultBps?: Record<EventSymbol, number> }>;
type State = EventMarkets & { reserve: string; reserved: string; open: number; payouts?: PayoutSchedule | null };
type Draft = Pick<EventPolicy, 'revision' | 'enabled' | 'markets'> & {
  maxOpenBySymbol: Record<EventSymbol, number>;
  enabledBySymbol: Record<EventSymbol, boolean>;
};

// Keep these defaults available while an older server still omits the payout schedule.
const legacyPayoutDefaults: Record<EventSymbol, Record<number, number>> = {
  BTC: { 180: 8080, 300: 8180, 600: 8200, 900: 8200, 1800: 8200 },
  ETH: { 300: 8080, 600: 8080, 1800: 8200 },
  GOLD: { 180: 8200, 300: 8200, 600: 8200, 1800: 8200 },
  SILVER: { 180: 8200, 300: 8200, 600: 8200, 1800: 8200 },
  CL: { 180: 8200, 300: 8200, 600: 8200, 900: 8200 },
};

function payoutLimitBps(seconds: number, payouts: State['payouts']) {
  const limit = seconds === 3600 ? 8500 : 8200;
  return Math.min(payouts?.[seconds]?.maxBps ?? limit, limit);
}

function editableRules(policy: EventPolicy, assets: EventAsset[], payouts: State['payouts']): Draft {
  const fallbackLimit = policy.maxOpen ?? 3;
  const maxOpenBySymbol = Object.fromEntries(assets.map(({ symbol }) => [symbol, policy.maxOpenBySymbol?.[symbol] ?? fallbackLimit]));
  const enabledBySymbol = Object.fromEntries(assets.map(({ symbol }) => [symbol, eventAssetEnabled(policy, symbol)]));
  const markets = assets.flatMap(({ symbol }) => eventDurations.map(seconds => {
    const market = policy.markets.find(row => row.symbol === symbol && row.seconds === seconds);
    const limit = payoutLimitBps(seconds, payouts);
    const defaultBps = payouts?.[seconds]?.defaultBps?.[symbol]
      ?? legacyPayoutDefaults[symbol]?.[seconds] ?? (seconds === 3600 ? 8500 : 8000);
    return {
      symbol, seconds, enabled: false, minAmount: '3', maxAmount: '100', ...market,
      profitBps: Math.min(market?.profitBps ?? defaultBps, limit),
      upProfitBps: market?.upProfitBps ? Math.min(market.upProfitBps, limit) : undefined,
      downProfitBps: market?.downProfitBps ? Math.min(market.downProfitBps, limit) : undefined,
      maxOpen: market?.maxOpen ?? maxOpenBySymbol[symbol],
    };
  }));
  return { revision: policy.revision, enabled: policy.enabled, maxOpenBySymbol, enabledBySymbol, markets };
}

export default function EventsPage({ staff, namespace = 'events' }: { staff: Staff; namespace?: 'events' | 'real-events' }) {
  const unit = namespace === 'events' ? '模拟 USDC' : staff.eventsCashNetwork === 'testnet' ? '测试 USDC' : '实盘 USDC';
  const [state, setState] = useState<State>();
  const [draft, setDraft] = useState<Draft>();
  const [symbol, setSymbol] = useState<EventSymbol>('BTC');
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<number>();
  const [publishing, setPublishing] = useState(false);
  const canPublish = staff.role !== 'support';
  const assets = state?.assets ?? legacyEventAssets;
  const selectedAsset = assets.find(asset => asset.symbol === symbol);
  const payouts = state?.payouts;
  const hasOverLimitRates = state?.markets.some(market => {
    const limit = payoutLimitBps(market.seconds, payouts);
    return Math.max(market.profitBps, market.upProfitBps ?? 0, market.downProfitBps ?? 0) > limit;
  });

  useEffect(() => {
    const controller = new AbortController();
    void readEventState<State>(controller.signal, namespace).then(value => {
      if (!controller.signal.aborted) {
        const nextDraft = editableRules(value, value.assets ?? legacyEventAssets, value.payouts);
        setState(value);
        setDraft(nextDraft);
        setError(undefined);
      }
    }).catch(problem => { if (!controller.signal.aborted) setError(errorText(problem)); });
    return () => controller.abort();
  }, [refresh, namespace]);

  function patchMarket(market: EventMarket, patch: Partial<EventMarket>) {
    setDraft(previous => previous && {
      ...previous, markets: previous.markets.map(item => item.symbol === market.symbol && item.seconds === market.seconds
        ? { ...item, ...patch } : item),
    });
  }

  async function publish() {
    if (!draft || !state || publishing) return;
    setPublishing(true);
    setError(undefined);
    setSaved(undefined);
    try {
      const result = await submit<EventPolicy>('/' + namespace + '/rules', staff.csrfToken, {
        baseRevision: draft.revision, enabled: draft.enabled, maxOpenBySymbol: draft.maxOpenBySymbol,
        enabledBySymbol: draft.enabledBySymbol, markets: draft.markets,
      });
      setDraft(editableRules(result, assets, state.payouts));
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
        <div><dt>可用赔付储备</dt><dd className="amount">{state?.reserve ?? '—'} <small>{unit}</small></dd></div>
        <div><dt>预留赔付</dt><dd className="amount">{state?.reserved ?? '—'} <small>{unit}</small></dd></div>
        <div><dt>未结算订单</dt><dd className="amount">{state?.open ?? '—'}</dd></div>
      </dl>
    </div>

    <section className="data-card event-rules-card" aria-label="事件合约规则">
      <Toolbar refresh={() => setRefresh(value => value + 1)} loading={publishing} actions={canPublish &&
        <Button type="primary" loading={publishing} disabled={!draft} onClick={() => void publish()}>发布规则</Button>}>
        <Tag color="blue">{unit}</Tag>
        <span>规则版本 {draft?.revision ?? '—'}</span>
        <span className="muted">
          赔付率上限：短于 60 分钟 {payoutLimitBps(60, payouts) / 100}% · 60 分钟 {payoutLimitBps(3600, payouts) / 100}%
        </span>
        {draft && <>
          <label>开放新单 <Switch aria-label="开放新单" checked={draft.enabled} disabled={!canPublish || publishing}
            onChange={enabled => setDraft({ ...draft, enabled })} /></label>
        </>}
      </Toolbar>
      {error && <Alert className="list-error" type="error" title={error} showIcon />}
      {saved && <Alert className="list-error" type="success" title={'规则版本 ' + saved + ' 已发布'} showIcon />}
      {hasOverLimitRates && <Alert className="list-error" type="warning" showIcon
        title="当前规则包含超限赔付率，表单已按期限上限调整，发布后生效。" />}
      {state?.maxOpen !== undefined && <Alert className="list-error" type="info" showIcon
        title={'当前版本的每用户总上限为 ' + state.maxOpen + ' 笔。发布后按币种和期限分别限额。'} />}
      {draft && <div className="event-rule-market">
        <Select<EventSymbol> aria-label="配置标的" value={symbol} onChange={setSymbol} virtual={false}
          options={assets.map(asset => ({ value: asset.symbol, label: eventAssetLabel(asset) }))} />
        <label>参与事件合约 <Switch aria-label={(selectedAsset?.name ?? symbol) + '参与事件合约'}
          checked={draft.enabledBySymbol[symbol]} disabled={!canPublish || publishing}
          onChange={checked => setDraft({ ...draft, enabledBySymbol: { ...draft.enabledBySymbol, [symbol]: checked } })} /></label>
        <label>{symbol} 每用户总持仓上限 <InputNumber aria-label={symbol + ' 每用户总持仓上限'} min={1} max={100} precision={0}
          value={draft.maxOpenBySymbol[symbol]} disabled={!canPublish || publishing}
          onChange={maxOpen => { if (maxOpen !== null) setDraft({ ...draft, maxOpenBySymbol: { ...draft.maxOpenBySymbol, [symbol]: maxOpen } }); }} /></label>
        {selectedAsset && <Tag color={state?.quotes?.[symbol] ? 'green' : 'default'} title={'Hyperliquid · ' + selectedAsset.oracleSymbol}>
          {state?.quotes?.[symbol] ? '预言机行情可用' : '暂无预言机行情'}
        </Tag>}
        {draft.enabledBySymbol[symbol] && !draft.markets.some(row => row.symbol === symbol && row.enabled) &&
          <span className="muted">开放至少一个期限后，交易端会显示该标的。</span>}
      </div>}
      <Table<EventMarket> rowKey={row => row.seconds} dataSource={draft?.markets.filter(row => row.symbol === symbol) ?? []}
        pagination={false} size="small" loading={!draft && !error} scroll={{ x: 870 }} columns={[
          { title: '期限', key: 'seconds', width: 80, render: (_, market) => market.seconds / 60 + ' 分钟' },
          { title: '开放', key: 'enabled', width: 85, render: (_, market) => <Switch
            aria-label={market.symbol + market.seconds / 60 + ' 分钟开放'} checked={market.enabled} disabled={!canPublish || publishing}
            onChange={enabled => patchMarket(market, { enabled })} /> },
          ...(['up', 'down'] as const).map(direction => ({
            title: (direction === 'up' ? '买涨' : '买跌') + '赔付率（%）', key: direction, width: 145,
            render: (_: unknown, market: EventMarket) => {
              const maxBps = payoutLimitBps(market.seconds, payouts);
              return <InputNumber
                aria-label={market.symbol + market.seconds / 60 + ' 分钟' + (direction === 'up' ? '买涨' : '买跌') + '赔付率'}
                min={0.01} max={maxBps / 100} precision={2} value={eventProfitBps(market, direction) / 100} disabled={!canPublish || publishing}
                onChange={value => {
                  if (value !== null) patchMarket(market, {
                    [direction === 'up' ? 'upProfitBps' : 'downProfitBps']: Math.min(Math.round(value * 100), maxBps),
                  });
                }} />;
            },
          })),
          { title: '单笔最低', key: 'min', width: 140, render: (_, market) => <Input
            aria-label={market.symbol + market.seconds / 60 + ' 分钟单笔最低'} inputMode="decimal"
            value={market.minAmount} disabled={!canPublish || publishing} onChange={e => patchMarket(market, { minAmount: e.target.value })} /> },
          { title: '单笔最高', key: 'max', width: 140, render: (_, market) => <Input
            aria-label={market.symbol + market.seconds / 60 + ' 分钟单笔最高'} inputMode="decimal"
            value={market.maxAmount} disabled={!canPublish || publishing} onChange={e => patchMarket(market, { maxAmount: e.target.value })} /> },
          { title: '期限持仓上限', key: 'maxOpen', width: 128, render: (_, market) => <InputNumber
            aria-label={market.symbol + market.seconds / 60 + ' 分钟持仓上限'} min={1} max={100} precision={0}
            value={market.maxOpen} disabled={!canPublish || publishing}
            onChange={maxOpen => { if (maxOpen !== null) patchMarket(market, { maxOpen }); }} /> },
        ]} />
    </section>
  </>;
}
