import { useEffect, useState } from 'react';
import { Alert, Button, InputNumber, Popconfirm, Select, Space, Switch, Table, Tag } from 'antd';
import { ShieldCheck } from 'lucide-react';
import { errorText, readEventRiskPolicy, submit, type EventRiskFlag, type EventRiskPolicy, type Staff } from './api';
import { NetAmount } from './event-platform-pnl';
import { Identifier, listEmpty, Results, Search, Time, Toolbar, useList } from './lists';

const statuses = [{ label: '已暂停', value: 'active' }, { label: '已解除', value: 'released' }, { label: '全部状态', value: '' }];
const flagsPath = '/events/risk/flags';

export default function EventRiskPage({ staff, onViewWallet }: { staff: Staff; onViewWallet: (address: string) => void }) {
  const canManage = staff.role === 'operator' || staff.role === 'approver' || staff.role === 'superadmin';
  const list = useList<EventRiskFlag>(flagsPath, { q: '', status: 'active' });
  const [releasing, setReleasing] = useState<string>();
  const [releaseError, setReleaseError] = useState<string>();

  async function release(flag: EventRiskFlag) {
    setReleasing(flag.id);
    setReleaseError(undefined);
    try {
      await submit(flagsPath + '/' + flag.id + '/release', staff.csrfToken);
      list.refresh();
    } catch (error) {
      setReleaseError(errorText(error));
    } finally {
      setReleasing(undefined);
    }
  }

  return <div className="event-risk">
    <RiskSettings staff={staff} canManage={canManage} onPublished={list.refresh} />
    <section className="data-card" aria-label="风控名单">
      <h2 className="event-risk-heading">风控名单</h2>
      <Toolbar refresh={list.refresh} loading={list.loading || Boolean(releasing)}>
        <Search placeholder="按钱包地址查询" onSearch={query => list.setFilter('q', query)} />
        <Select aria-label="风控状态" virtual={false} value={list.filters.status} options={statuses}
          onChange={value => list.setFilter('status', value)} />
      </Toolbar>
      {releaseError && <Alert type="error" showIcon title={releaseError} className="list-error" />}
      <Results list={list}>
        <Table<EventRiskFlag> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
          locale={{ emptyText: listEmpty({ ...list, filters: { q: list.filters.q ?? '' } }, '暂无风控记录', ShieldCheck) }}
          scroll={{ x: 1030 }} columns={[
            { title: '钱包地址', key: 'wallet', width: 174, render: (_, row) => <div className="event-report-wallet">
              <Identifier value={row.address} />
              <Button type="link" size="small" onClick={() => onViewWallet(row.address)}>查看订单</Button>
            </div> },
            { title: '触发原因', key: 'reason', width: 180, render: (_, row) => <Space wrap size={[0, 4]}>
              {row.winTriggered && <Tag color="orange">连胜达阈值</Tag>}
              {row.netTriggered && <Tag color="orange">净盈利达阈值</Tag>}
            </Space> },
            { title: '连胜', dataIndex: 'winStreak', width: 70, align: 'right', render: (value: number) => value + ' 笔' },
            { title: '净盈利（模拟 USDC）', dataIndex: 'netProfit', width: 155, align: 'right',
              render: (value: string) => <NetAmount value={value} /> },
            { title: '触发时间', key: 'flagged', width: 158, render: (_, row) => <Time value={row.flaggedAt} seconds /> },
            { title: '状态', key: 'status', width: 155, render: (_, row) => row.releasedAt
              ? <div className="event-risk-status"><Tag>已解除</Tag><Time value={row.releasedAt} seconds /></div>
              : <Tag color="volcano">已暂停</Tag> },
            ...(canManage ? [{ title: '操作', key: 'action', width: 108, render: (_: unknown, row: EventRiskFlag) => row.releasedAt
              ? '—' : <Popconfirm title="解除开单暂停？" description="解除后，此钱包的风控数据重新累计。"
                okText="解除暂停" cancelText="取消" onConfirm={() => release(row)}>
                <Button size="small" disabled={Boolean(releasing)} loading={releasing === row.id}>解除暂停</Button>
              </Popconfirm> }] : []),
          ]} />
      </Results>
    </section>
  </div>;
}

function RiskSettings({ staff, canManage, onPublished }: { staff: Staff; canManage: boolean; onPublished: () => void }) {
  const [draft, setDraft] = useState<EventRiskPolicy>();
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: 'error' | 'success'; text: string }>();

  useEffect(() => {
    const controller = new AbortController();
    void readEventRiskPolicy(controller.signal).then(policy => {
      if (!controller.signal.aborted) setDraft(policy);
    }).catch(error => {
      if (!controller.signal.aborted) setNotice({ type: 'error', text: errorText(error) });
    });
    return () => controller.abort();
  }, [revision]);

  function refresh() {
    setNotice(undefined);
    setDraft(undefined);
    setRevision(value => value + 1);
  }

  function patch(changes: Partial<EventRiskPolicy>) {
    setNotice(undefined);
    setDraft(previous => previous && { ...previous, ...changes });
  }

  async function save() {
    if (!draft) return;
    setNotice(undefined);
    setSaving(true);
    const { enabled, winLimit, profitLimit } = draft;
    try {
      setDraft(await submit<EventRiskPolicy>('/events/risk/settings', staff.csrfToken, {
        baseRevision: draft.revision, enabled, winLimit, profitLimit,
      }));
      setNotice({ type: 'success', text: '风控规则已保存' });
      onPublished();
    } catch (error) {
      setNotice({ type: 'error', text: errorText(error) });
    } finally {
      setSaving(false);
    }
  }

  const disabled = !canManage || saving;
  const missingLimits = draft?.enabled && draft.winLimit === 0 && Number(draft.profitLimit) === 0;
  return <section className="data-card" aria-label="风控规则">
    <Toolbar refresh={refresh} loading={saving || (!draft && !notice)} actions={canManage &&
      <Button type="primary" loading={saving} disabled={!draft || missingLimits} onClick={() => void save()}>保存规则</Button>}>
      <h2>风控规则</h2>
      {draft && <Tag>版本 {draft.revision}</Tag>}
      <Tag color="blue">模拟 USDC</Tag>
    </Toolbar>
    {notice && <Alert className="list-error" type={notice.type} title={notice.text} showIcon />}
    {draft && <div className="event-risk-settings">
      <div className="event-risk-fields">
        <label>启用自动风控
          <Switch aria-label="启用自动风控" checked={draft.enabled} disabled={disabled}
            onChange={enabled => patch({ enabled })} />
        </label>
        <label>连续盈利笔数
          <InputNumber aria-label="连续盈利笔数" min={0} max={2147483647} precision={0} value={draft.winLimit}
            disabled={disabled} onChange={value => patch({ winLimit: value ?? 0 })} />
        </label>
        <label>累计净盈利（模拟 USDC）
          <InputNumber<string> aria-label="累计净盈利（模拟 USDC）" min="0" max="1000000" precision={6} stringMode
            value={draft.profitLimit} disabled={disabled} onChange={value => patch({ profitLimit: value ?? '0' })} />
        </label>
      </div>
      <p>任一阈值达到即暂停该钱包开新单。阈值设为 0 可关闭该项，启用时至少设置一项。</p>
      <p>从启用或最近一次解除暂停起累计已结算订单。亏损中断连胜，平局和退款跳过。关闭规则后，已暂停的钱包仍需人工解除。</p>
    </div>}
  </section>;
}
