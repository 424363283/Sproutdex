import { useEffect, useId, useState, type ReactNode } from 'react';
import { Alert, Button, Input, InputNumber, Popconfirm, Select, Space, Switch, Table, Tabs, Tag, Tooltip } from 'antd';
import { CircleHelp, ShieldCheck } from 'lucide-react';
import {
  errorText, readEventExposureLimits, readEventRiskPolicy, RequestError, saveEventRiskPolicy, submit,
  type EventExposureHit, type EventExposureLimit, type EventRiskFlag, type EventRiskNamespace, type EventRiskPolicy, type EventWalletRestriction, type RiskPolicySnapshot, type Staff,
} from './api';
import { NetAmount } from './event-platform-pnl';
import { Identifier, listEmpty, Results, Search, Time, Toolbar, useList } from './lists';

const statuses = [{ label: '生效中', value: 'active' }, { label: '已结束', value: 'released' }, { label: '全部状态', value: '' }];
const reasons: Record<string, string> = {
  order_count: '下单频率达阈值', order_stake: '累计本金达阈值', order_count_and_stake: '下单频率及本金达阈值',
};
type Notice = { type: 'error' | 'success'; text: string };
type Controls = { staff: Staff; namespace: EventRiskNamespace; canManage: boolean };

export default function EventRiskPage({ staff, namespace = 'events', onViewWallet }: {
  staff: Staff; namespace?: EventRiskNamespace; onViewWallet?: (address: string) => void;
}) {
  const canManage = staff.role === 'operator' || staff.role === 'approver' || staff.role === 'superadmin';
  const controls = { staff, namespace, canManage };
  const path = '/' + namespace + '/risk';
  const list = useList<EventRiskFlag>(path + '/flags', { q: '', status: 'active' });
  return <Tabs items={[
    { key: 'rules', label: '全体规则', children: <div className="event-risk">
      <RiskSettings {...controls} onPublished={list.refresh} />
      <ExposureSettings {...controls} />
    </div> },
    { key: 'wallets', label: '钱包限制', children: <WalletSettings {...controls} onSaved={list.refresh} /> },
    { key: 'history', label: '触发记录', children: <div className="event-risk">
      <RiskHistory {...controls} list={list} onViewWallet={onViewWallet} />
      <ExposureHistory namespace={namespace} />
    </div> },
  ]} />;
}

function RiskHistory({ staff, namespace, canManage, list, onViewWallet }: Controls & {
  list: ReturnType<typeof useList<EventRiskFlag>>; onViewWallet?: (address: string) => void;
}) {
  const [releasing, setReleasing] = useState<string>();
  const [releaseError, setReleaseError] = useState<string>();
  async function release(flag: EventRiskFlag) {
    setReleasing(flag.id);
    setReleaseError(undefined);
    try {
      await submit('/' + namespace + '/risk/flags/' + flag.id + '/release', staff.csrfToken);
      list.refresh();
    } catch (error) {
      setReleaseError(errorText(error));
    } finally {
      setReleasing(undefined);
    }
  }
  return <section className="data-card" aria-label="风控触发记录">
    <Toolbar refresh={list.refresh} loading={list.loading || Boolean(releasing)}>
      <h2>风控触发记录</h2>
      <Search placeholder="按钱包地址查询" onSearch={query => list.setFilter('q', query)} />
      <Select aria-label="风控状态" value={list.filters.status} options={statuses} onChange={value => list.setFilter('status', value)} />
    </Toolbar>
    {releaseError && <Alert type="error" showIcon title={releaseError} className="list-error" />}
    <Results list={list}>
      <Table<EventRiskFlag> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty({ ...list, filters: { q: list.filters.q ?? '' } }, '暂无风控记录', ShieldCheck) }}
        scroll={{ x: 1080 }} columns={[
          { title: '钱包', key: 'wallet', width: 172, render: (_, row) => <div className="event-report-wallet">
            <Identifier value={row.address} />
            {onViewWallet && <Button type="link" size="small" onClick={() => onViewWallet(row.address)}>查看订单</Button>}
          </div> },
          { title: '触发原因', key: 'reason', width: 180, render: (_, row) => <Space wrap size={[0, 4]}>
            {row.source === 'manual' && <span>{row.detail}</span>}
            {row.triggerKind === 'submission' && <Tag color="orange">{reasons[row.detail] ?? '下单活动达阈值'}</Tag>}
            {!!row.requestMetrics?.orderLimit && <span>{row.requestMetrics.orderCount} / {row.requestMetrics.orderLimit} 笔</span>}
            {row.requestMetrics && Number(row.requestMetrics.stakeLimit) > 0
              && <span>{row.requestMetrics.stake} / {row.requestMetrics.stakeLimit} USDC</span>}
            {row.policyRevision && <Tag>规则版本 {row.policyRevision}</Tag>}
            {row.winTriggered && <Tag color="orange">连胜 {row.winStreak} 笔</Tag>}
            {row.netTriggered && <Tag color="orange">净盈利 <NetAmount value={row.netProfit} /></Tag>}
          </Space> },
          { title: '动作', key: 'action', width: 174, render: (_, row) => row.stage !== 'limited'
            ? <Tag color="volcano">暂停开新单</Tag>
            : <div className="event-risk-status">
              <Tag color="gold">限额</Tag>
              {Number(row.maxAmount) > 0 && <span>单笔最多 {row.maxAmount} USDC</span>}
              {row.maxOpen > 0 && <span>同时最多 {row.maxOpen} 单</span>}
            </div> },
          { title: '触发时间', key: 'flagged', width: 154, render: (_, row) => <Time value={row.flaggedAt} seconds /> },
          { title: '到期时间', key: 'expires', width: 150, render: (_, row) => row.expiresAt ? <Time value={row.expiresAt} seconds /> : '人工解除' },
          { title: '状态', key: 'status', width: 150, render: (_, row) => row.releasedAt
            ? <div className="event-risk-status"><Tag>已结束</Tag><Time value={row.releasedAt} seconds /></div>
            : <Tag color="blue">生效中</Tag> },
          ...(canManage ? [{ title: '操作', key: 'release', width: 94, render: (_: unknown, row: EventRiskFlag) => row.releasedAt
            ? '—' : <Popconfirm title="解除这条风控限制？" okText="解除" cancelText="取消" onConfirm={() => release(row)}>
              <Button size="small" disabled={Boolean(releasing)} loading={releasing === row.id}>解除</Button>
            </Popconfirm> }] : []),
        ]} />
    </Results>
  </section>;
}

function RiskField({ label, tip, children }: { label: string; tip: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div className="event-risk-field">
    <div className="event-risk-label">
      <label htmlFor={id}>{label}</label>
      <Tooltip title={tip} trigger={['hover', 'focus', 'click']}>
        <button type="button" className="event-risk-help" aria-label={'查看「' + label + '」的说明'}>
          <CircleHelp size={15} aria-hidden />
        </button>
      </Tooltip>
    </div>
    {children(id)}
  </div>;
}

function RiskSettings({ staff, namespace, canManage, onPublished }: Controls & { onPublished: () => void }) {
  const [snapshot, setSnapshot] = useState<RiskPolicySnapshot>();
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const draft = snapshot?.policy;
  const supportsExtendedRisk = snapshot?.supportsExtendedRisk === true;
  useEffect(() => {
    const controller = new AbortController();
    void readEventRiskPolicy(controller.signal, namespace).then(result => {
      if (!controller.signal.aborted) setSnapshot(result);
    }).catch(error => {
      if (!controller.signal.aborted) setNotice({ type: 'error', text: errorText(error) });
    });
    return () => controller.abort();
  }, [namespace, reload]);

  function patch(changes: Partial<EventRiskPolicy>) {
    setNotice(undefined);
    setSnapshot(previous => previous && { ...previous, policy: { ...previous.policy, ...changes } });
  }

  async function save() {
    if (!snapshot) return;
    setNotice(undefined);
    setSaving(true);
    try {
      setSnapshot(await saveEventRiskPolicy(namespace, staff.csrfToken, snapshot));
      setNotice({ type: 'success', text: '风控规则已保存' });
      onPublished();
    } catch (error) {
      setNotice({ type: 'error', text: errorText(error) });
    } finally {
      setSaving(false);
    }
  }

  const disabled = !canManage || saving;
  const extendedDisabled = disabled || !supportsExtendedRisk;
  const hasSettlementThreshold = Boolean(draft?.winLimit || Number(draft?.profitLimit));
  const hasOrderThreshold = supportsExtendedRisk && Boolean(draft?.orderLimit || Number(draft?.stakeLimit));
  const missingLimits = draft?.enabled && !hasSettlementThreshold && !hasOrderThreshold;
  const settlementPeriod = supportsExtendedRisk ? '统计窗口内' : '启用或最近一次解除限制后';
  return <section className="data-card" aria-label="自动钱包风控">
    <Toolbar refresh={() => { setSnapshot(undefined); setNotice(undefined); setReload(value => value + 1); }}
      loading={saving || (!draft && !notice)} actions={canManage &&
        <Button type="primary" loading={saving} disabled={!draft || missingLimits} onClick={() => void save()}>保存规则</Button>}>
      <h2>自动钱包风控</h2>
      {draft && <Tag>版本 {draft.revision}</Tag>}
      <Tag color="blue">{namespace === 'events' ? '模拟 USDC' : staff.eventsCashNetwork === 'testnet' ? '测试 USDC' : '托管 USDC'}</Tag>
    </Toolbar>
    {notice && <Alert className="list-error" type={notice.type} title={notice.text} showIcon />}
    {draft && !supportsExtendedRisk && <Alert className="list-error" type="warning" showIcon
      title="当前运营服务使用旧版风控"
      description="旧版使用连赢和净盈利判断，命中时会暂停开单。其余字段展示新版默认值，更新运营服务后可编辑并生效。" />}
    {draft && <div className="event-risk-settings">
      <div className="event-risk-fields">
        <RiskField label="启用自动风控" tip="开启后按钱包分别统计。任一启用的阈值达到时，对命中的钱包执行当前规则。已经生效的限制可在触发记录中查看。">
          {id => <Switch id={id} checked={draft.enabled} disabled={disabled} onChange={enabled => patch({ enabled })} />}
        </RiskField>
        <RiskField label="适用标的" tip="选择要计入触发条件的交易标的，例如 BTC 或 ETH。留空会统计所有标的。触发后的钱包限额覆盖该资金环境内的事件合约。">
          {id => <Input id={id} placeholder="全部" value={draft.symbol} disabled={extendedDisabled}
            onChange={event => patch({ symbol: event.target.value.trim().toUpperCase() })} />}
        </RiskField>
        <RiskField label="适用期限（秒）" tip="筛选合约本身的持续时间。例如填 300 只统计 5 分钟合约。填 0 统计所有期限。">
          {id => <InputNumber id={id} min={0} max={86400} precision={0} value={draft.seconds} disabled={extendedDisabled}
            onChange={seconds => patch({ seconds: seconds ?? 0 })} />}
        </RiskField>
        <RiskField label="滚动统计（秒）" tip="每次判断都往回看这段时间。例如 900 代表最近 15 分钟。启用规则、触发或解除后，计数从相应的时间重新累计。">
          {id => <InputNumber id={id} min={1} max={2592000} precision={0} value={draft.windowSeconds} disabled={extendedDisabled}
            onChange={windowSeconds => patch({ windowSeconds: windowSeconds ?? 900 })} />}
        </RiskField>
      </div>
      <div className="event-risk-fields">
        <RiskField label="下单笔数" tip="统计窗口内该钱包进入待成交队列的请求数，包含后来取消的请求。同一笔请求重试只计一次。填 0 关闭这项条件。">
          {id => <InputNumber id={id} min={0} max={2147483647} precision={0} value={draft.orderLimit} disabled={extendedDisabled}
            onChange={orderLimit => patch({ orderLimit: orderLimit ?? 0 })} />}
        </RiskField>
        <RiskField label="累计下单本金（USDC）" tip="汇总窗口内该钱包进入待成交队列的请求本金，包含后来取消的请求。例如超过或达到 100 USDC 就触发。填 0 关闭这项条件。">
          {id => <AmountInput id={id} value={draft.stakeLimit} disabled={extendedDisabled} onChange={stakeLimit => patch({ stakeLimit })} />}
        </RiskField>
        <RiskField label="连续盈利笔数" tip={settlementPeriod + '，统计已结算的连续赢单数。亏损会中断连赢，平局和退款会跳过。填 0 关闭这项条件。'}>
          {id => <InputNumber id={id} min={0} max={2147483647} precision={0} value={draft.winLimit} disabled={disabled}
            onChange={winLimit => patch({ winLimit: winLimit ?? 0 })} />}
        </RiskField>
        <RiskField label="累计净盈利（USDC）" tip={settlementPeriod + '，计算已结算订单的盈利减去亏损。例如赢 40 USDC、亏 15 USDC，累计净盈利是 25 USDC。填 0 关闭这项条件。'}>
          {id => <AmountInput id={id} value={draft.profitLimit} disabled={disabled} onChange={profitLimit => patch({ profitLimit })} />}
        </RiskField>
      </div>
      <div className="event-risk-fields">
        <RiskField label="首次单笔上限（USDC）" tip="首次触发后，每笔新单最多可用的本金。例如填 2，原先最多可下 100 USDC 的钱包，触发后每笔最多可下 2 USDC。">
          {id => <AmountInput id={id} value={draft.restrictedAmount} disabled={extendedDisabled}
            onChange={restrictedAmount => patch({ restrictedAmount })} />}
        </RiskField>
        <RiskField label="首次同时订单上限" tip="首次触发后，这个钱包同时能持有的订单总数。待成交和已成交未结算的订单都占名额。填 1 表示要等现有订单处理完才能再下单。">
          {id => <InputNumber id={id} min={1} max={1000} precision={0} value={draft.restrictedOpen} disabled={extendedDisabled}
            onChange={restrictedOpen => patch({ restrictedOpen: restrictedOpen ?? 1 })} />}
        </RiskField>
        <RiskField label="每次限制时长（秒）" tip="限额或暂停从本次触发起持续的时间。例如 1800 代表 30 分钟。到期后自动解除这一条限制。">
          {id => <InputNumber id={id} min={1} max={2592000} precision={0} value={draft.restrictionSeconds} disabled={extendedDisabled}
            onChange={restrictionSeconds => patch({ restrictionSeconds: restrictionSeconds ?? 1800 })} />}
        </RiskField>
        <RiskField label="限制期间再次触发" tip="钱包仍在限额期内，新活动再次达到阈值时，可以暂停接收新单，或保留限额并从此次触发重新计时。">
          {id => <Select id={id} value={draft.repeatAction} disabled={extendedDisabled} onChange={repeatAction => patch({ repeatAction })}
            options={[{ value: 'pause', label: '暂停开单' }, { value: 'limit', label: '延长限额' }]} />}
        </RiskField>
      </div>
      {missingLimits && <p role="status">启用自动风控前，请至少设置一个大于 0 的触发阈值。</p>}
    </div>}
  </section>;
}

function AmountInput({ id, value, onChange, disabled }: { id: string; value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return <InputNumber<string> id={id} min="0" max="1000000" precision={6} stringMode value={value}
    disabled={disabled} onChange={next => onChange(next ?? '0')} />;
}

const walletDefaults: EventWalletRestriction = { address: '', action: 'limit', maxAmount: '2', maxOpen: 1, forSeconds: 1800, reason: '' };
function WalletSettings({ staff, namespace, canManage, onSaved }: Controls & { onSaved: () => void }) {
  const [draft, setDraft] = useState(walletDefaults);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const patch = (changes: Partial<EventWalletRestriction>) => {
    setNotice(undefined);
    setDraft(previous => ({ ...previous, ...changes }));
  };
  async function save() {
    setBusy(true);
    try {
      await submit('/' + namespace + '/risk/wallets', staff.csrfToken, draft);
      setNotice({ type: 'success', text: '钱包限制已生效，可在触发记录查看或解除' });
      onSaved();
    } catch (error) {
      setNotice({ type: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  }
  const disabled = !canManage || busy;
  const valid = /^0x[0-9a-f]{40}$/i.test(draft.address.trim()) && Boolean(draft.reason.trim())
    && (draft.action === 'pause' || Number(draft.maxAmount) > 0 || draft.maxOpen > 0);
  return <section className="data-card" aria-label="钱包限制">
    <div className="event-risk-settings">
      <h2>钱包限制</h2>
      {notice && <Alert type={notice.type} title={notice.text} showIcon />}
      <div className="event-risk-fields">
        <RiskField label="钱包地址" tip="填写要限制的钱包地址。该钱包需要在当前资金环境中完成验证。">
          {id => <Input id={id} disabled={disabled} value={draft.address} onChange={event => patch({ address: event.target.value })} />}
        </RiskField>
        <RiskField label="动作" tip="降低额度允许钱包在新额度内下单。暂停开单会拒绝该钱包的新单。已成交订单按原规则结算。">
          {id => <Select id={id} value={draft.action} disabled={disabled} onChange={action => patch({ action })}
            options={[{ value: 'limit', label: '降低额度' }, { value: 'pause', label: '暂停开单' }]} />}
        </RiskField>
        {draft.action === 'limit' && <>
          <RiskField label="单笔上限（USDC）" tip="该钱包每笔新单最多可用的本金。填 0 时，这项额度由其他生效规则决定。">
            {id => <AmountInput id={id} disabled={disabled} value={draft.maxAmount} onChange={maxAmount => patch({ maxAmount })} />}
          </RiskField>
          <RiskField label="同时订单上限" tip="该钱包同一时间的待成交和已成交未结算订单总数。填 0 时，这项额度由其他生效规则决定。">
            {id => <InputNumber id={id} min={0} max={1000} precision={0} disabled={disabled} value={draft.maxOpen}
              onChange={maxOpen => patch({ maxOpen: maxOpen ?? 0 })} />}
          </RiskField>
        </>}
        <RiskField label="生效时长（秒）" tip="从应用限制起持续多久。例如 1800 代表 30 分钟。填 0 时，运营人员可在触发记录中手动解除。">
          {id => <InputNumber id={id} min={0} max={2592000} precision={0} disabled={disabled} value={draft.forSeconds}
            onChange={forSeconds => patch({ forSeconds: forSeconds ?? 0 })} />}
        </RiskField>
        <RiskField label="原因" tip="记录限额或暂停开单的原因，供运营人员在触发记录和后续审计中复核。">
          {id => <Input id={id} maxLength={240} disabled={disabled} value={draft.reason} onChange={event => patch({ reason: event.target.value })} />}
        </RiskField>
      </div>
      {canManage && <Popconfirm title="应用此钱包限制？" okText="应用" cancelText="取消" onConfirm={save}>
        <Button type="primary" loading={busy} disabled={!valid}>应用限制</Button>
      </Popconfirm>}
    </div>
  </section>;
}

const exposureDefaults: EventExposureLimit = { symbol: '', seconds: 0, direction: '', bucketSeconds: 0, maxProfit: '0' };
function ExposureSettings({ staff, namespace, canManage }: Controls) {
  const [draft, setDraft] = useState(exposureDefaults);
  const [limits, setLimits] = useState<EventExposureLimit[]>();
  const [notice, setNotice] = useState<Notice>();
  const [loadError, setLoadError] = useState<Error>();
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const path = '/' + namespace + '/risk/exposure';
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(undefined);
    void readEventExposureLimits(controller.signal, namespace).then(rows => {
      if (!controller.signal.aborted) setLimits(rows);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error : new Error(errorText(error)));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [namespace, reload]);
  const patch = (changes: Partial<EventExposureLimit>) => {
    setNotice(undefined);
    setDraft(previous => ({ ...previous, ...changes }));
  };
  const disabled = !canManage || busy || loading || Boolean(loadError);
  const unavailable = loadError instanceof RequestError && loadError.status === 404;
  function refresh() {
    setLoading(true);
    setReload(value => value + 1);
  }

  async function update(id?: number) {
    if (disabled) return;
    setBusy(true);
    try {
      await submit(id ? path + '/' + id + '/remove' : path, staff.csrfToken, id ? undefined : draft);
      setNotice({ type: 'success', text: id ? '已移除赔付上限' : '赔付上限已保存' });
      refresh();
    } catch (error) {
      setNotice({ type: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  }

  return <section className="data-card" aria-label="全体赔付上限">
    <Toolbar refresh={refresh} loading={busy || loading}>
      <h2>全体赔付上限</h2>
    </Toolbar>
    {loadError && <Alert className="list-error" type={unavailable ? 'warning' : 'error'} showIcon
      title={unavailable ? '当前运营服务暂未提供赔付上限接口' : '全体赔付上限加载失败'}
      description={unavailable ? '更新运营服务后，点击右上方的刷新按钮。' : '请用右上方的刷新按钮重试。'} />}
    {notice && <Alert className="list-error" type={notice.type} title={notice.text} showIcon />}
    {canManage && <div className="event-risk-settings">
      <div className="event-risk-fields">
        <RiskField label="标的" tip="选择共用这条赔付额度的交易标的，例如 BTC。所有钱包在该标的、所选范围内的订单都会合并统计。">
          {id => <Input id={id} placeholder="例如 BTC" value={draft.symbol} disabled={disabled}
            onChange={event => patch({ symbol: event.target.value.trim().toUpperCase() })} />}
        </RiskField>
        <RiskField label="合约期限（秒）" tip="筛选合约从成交到到期的时长。例如填 300，只统计 5 分钟合约。填 0 时合并所有期限。">
          {id => <InputNumber id={id} min={0} max={86400} precision={0} value={draft.seconds} disabled={disabled}
            onChange={seconds => patch({ seconds: seconds ?? 0 })} />}
        </RiskField>
        <RiskField label="方向" tip="选择这条额度适用于买涨、买跌或两个方向合并。选择全部时，两个方向共用同一个上限。">
          {id => <Select id={id} value={draft.direction} disabled={disabled} onChange={direction => patch({ direction })}
            options={[{ value: '', label: '全部' }, { value: 'up', label: '买涨' }, { value: 'down', label: '买跌' }]} />}
        </RiskField>
        <RiskField label="到期时间段（秒）" tip="按订单到期的时刻分组，每个时间段单独计算额度。例如填 300，10:00 至 10:05 前到期的订单共用额度。填 0 时合并所有到期时刻。">
          {id => <InputNumber id={id} min={0} max={86400} precision={0} value={draft.bucketSeconds} disabled={disabled}
            onChange={bucketSeconds => patch({ bucketSeconds: bucketSeconds ?? 0 })} />}
        </RiskField>
        <RiskField label="最大未结算净赔付（USDC）" tip="合计同范围内未结算订单猜对时应额外支付的盈利。如果加上新单会超过这个额度，系统会拒绝新单。已有订单按原规则结算。">
          {id => <AmountInput id={id} value={draft.maxProfit} disabled={disabled} onChange={maxProfit => patch({ maxProfit })} />}
        </RiskField>
        <Button type="primary" disabled={disabled || !draft.symbol || Number(draft.maxProfit) <= 0} onClick={() => void update()}>保存上限</Button>
      </div>
      <p>相同标的、合约期限、方向和到期时间段再次保存，会更新该条上限。</p>
    </div>}
    {!loadError && limits && <Table<EventExposureLimit> rowKey={row => String(row.id)} dataSource={limits} pagination={false} scroll={{ x: 640 }}
      loading={loading} locale={{ emptyText: '尚未配置赔付上限' }}
      columns={[
        { title: '规则', dataIndex: 'id', render: (id: number) => '#' + id },
        { title: '标的', dataIndex: 'symbol' },
        { title: '期限', dataIndex: 'seconds', render: (seconds: number) => seconds ? seconds + ' 秒' : '全部' },
        { title: '方向', dataIndex: 'direction', render: (direction: string) => direction === 'up' ? '买涨' : direction === 'down' ? '买跌' : '全部' },
        { title: '到期时间段', dataIndex: 'bucketSeconds', render: (seconds: number) => seconds ? seconds + ' 秒' : '合并' },
        { title: '最大净赔付', dataIndex: 'maxProfit', render: (value: string) => value + ' USDC' },
        ...(canManage ? [{ title: '操作', key: 'remove', render: (_: unknown, row: EventExposureLimit) =>
          <Popconfirm title="移除此赔付上限？" okText="移除" cancelText="取消" onConfirm={async () => { if (row.id) await update(row.id); }}>
            <Button size="small" disabled={disabled}>移除</Button>
          </Popconfirm> }] : []),
      ]} />}
  </section>;
}

function ExposureHistory({ namespace }: { namespace: EventRiskNamespace }) {
  const list = useList<EventExposureHit>('/' + namespace + '/risk/exposure/hits', { q: '' });
  return <section className="data-card" aria-label="全体赔付上限记录">
    <Toolbar refresh={list.refresh} loading={list.loading}>
      <h2>全体赔付上限记录</h2>
      <Search placeholder="按钱包地址查询" onSearch={query => list.setFilter('q', query)} />
    </Toolbar>
    <Results list={list}>
      <Table<EventExposureHit> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无全体上限记录', ShieldCheck) }} scroll={{ x: 760 }}
        columns={[
          { title: '规则', dataIndex: 'ruleId', render: (id: number) => '#' + id },
          { title: '钱包', dataIndex: 'address', render: (address: string) => <Identifier value={address} /> },
          { title: '订单', key: 'intent', render: (_, row) => row.symbol + ' · ' + (row.seconds / 60) + ' 分钟 · ' + (row.direction === 'up' ? '买涨' : '买跌') },
          { title: '本金', dataIndex: 'amount', render: (amount: string) => amount + ' USDC' },
          { title: '拒绝时间', dataIndex: 'decidedAt', render: (value: string) => <Time value={value} seconds /> },
        ]} />
    </Results>
  </section>;
}
