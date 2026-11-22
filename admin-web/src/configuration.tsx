import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Form, Input, InputNumber, Modal, Select, Skeleton, Switch, Table, Tag } from 'antd';
import { CirclePause, Plus, Settings2 } from 'lucide-react';
import { errorText, readPage, submit, type ConfigDraft, type ConfigRevision, type Mode, type Staff } from './api';
import { Identifier, Network, Results, Time, Toolbar, listEmpty, networkName, networks, useList } from './lists';

const revisions = {
  draft: { label: '待审批', color: 'gold' },
  published: { label: '生效中', color: 'success' },
  superseded: { label: '已替换', color: 'default' },
};
const revisionOptions = [{ label: '全部状态', value: '' }, ...Object.entries(revisions).map(([value, { label }]) => ({ label, value }))];
const selectableNetworks = networks.filter(network => network.value);
const feeLabel = (units: number | null) => units === null ? '关闭' : String(units / 1000) + '%';
const announcementBytes = 600;
const utf8Length = (value: string) => new TextEncoder().encode(value).length;

type Action = { kind: 'inspect'; config: ConfigRevision } | { kind: 'draft' } | { kind: 'pause' };

export function ConfigurationPage({ staff }: { staff: Staff }) {
  const list = useList<ConfigRevision>('/config', { mode: '', status: '' });
  const [action, setAction] = useState<Action>();
  const defaultNetwork = list.filters.mode === 'mainnet' ? 'mainnet' : 'testnet';
  const close = (changed = false) => {
    setAction(undefined);
    if (changed) { list.setFilter('status', ''); list.refresh(); }
  };
  return <section className="data-card" aria-label="运营配置版本">
    <Toolbar refresh={list.refresh} loading={list.loading} actions={<>
      {staff.role !== 'support' && <Button danger icon={<CirclePause size={15} />} onClick={() => setAction({ kind: 'pause' })}>暂停充值</Button>}
      {(staff.role === 'operator' || staff.role === 'superadmin') && <Button type="primary" icon={<Plus size={16} />} onClick={() => setAction({ kind: 'draft' })}>新建草稿</Button>}
    </>}>
      <Select aria-label="网络" virtual={false} options={networks} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
      <Select aria-label="配置状态" virtual={false} options={revisionOptions} value={list.filters.status} onChange={value => list.setFilter('status', value)} />
    </Toolbar>
    <Results list={list}>
      <Table<ConfigRevision> rowKey="id" dataSource={list.items} pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无配置版本', Settings2) }} size="middle" scroll={{ x: 880 }} columns={[
          { title: '网络', key: 'mode', width: 90, render: (_, config) => <Network mode={config.mode} /> },
          { title: '版本', dataIndex: 'revision', width: 80 },
          { title: '状态', key: 'status', width: 110,
            render: (_, config) => <Tag color={revisions[config.status]?.color}>{revisions[config.status]?.label ?? config.status}</Tag> },
          { title: '站内充值', key: 'deposit', width: 105, render: (_, config) => config.depositEnabled ? '开放' : '关闭' },
          { title: '服务费率', key: 'fee', width: 110, render: (_, config) => feeLabel(config.feeRateTenthsBps) },
          { title: '创建人', key: 'creator', render: (_, config) => <Identifier value={config.createdBy} name={config.createdByName} /> },
          { title: '生效时间', key: 'published', width: 167, render: (_, config) => <Time value={config.publishedAt} /> },
          { title: '操作', key: 'actions', width: 96,
            render: (_, config) => <Button type="link" onClick={() => setAction({ kind: 'inspect', config })}>
              {canPublish(staff, config) ? '审批' : '查看'}
            </Button> },
        ]} />
    </Results>
    {action?.kind === 'draft' && <DraftModal staff={staff} initialMode={defaultNetwork} close={close} />}
    {action?.kind === 'inspect' && <RevisionModal staff={staff} config={action.config} close={close} />}
    {action?.kind === 'pause' && <PauseModal staff={staff} initialMode={defaultNetwork} close={close} />}
  </section>;
}

type CloseAction = (changed?: boolean) => void;
type Editable = { baseRevision: number; depositEnabled: boolean; chargeFee: boolean; feePercent: number | null; announcement: string };

function DraftModal({ staff, initialMode, close }: { staff: Staff; initialMode: Mode; close: CloseAction }) {
  const [mode, setMode] = useState(initialMode);
  const [fields, setFields] = useState<Editable>();
  const [readError, setReadError] = useState<string>();
  const [readRevision, setReadRevision] = useState(0);
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    void readPage<ConfigRevision>('/config', { mode, status: 'published' }, '', controller.signal).then(page => {
      if (controller.signal.aborted) return;
      const current = page.items?.find(item => item.status === 'published');
      setFields({
        baseRevision: current?.revision ?? 0,
        depositEnabled: current?.depositEnabled ?? false,
        chargeFee: current?.feeRateTenthsBps != null,
        feePercent: current?.feeRateTenthsBps != null ? current.feeRateTenthsBps / 1000 : .01,
        announcement: current?.announcement ?? '',
      });
    }).catch(error => {
      if (!controller.signal.aborted) setReadError(errorText(error));
    });
    return () => controller.abort();
  }, [mode, readRevision]);

  function patchFields(update: Partial<Editable>) {
    setFields(previous => previous && { ...previous, ...update });
  }

  const validFee = !fields?.chargeFee || (fields.feePercent != null && fields.feePercent >= 0.001 && fields.feePercent <= 0.1);
  const validAnnouncement = !fields || utf8Length(fields.announcement.trim()) <= announcementBytes;
  async function save() {
    if (writing || !fields || !validFee || !validAnnouncement) return;
    setWriting(true);
    setProblem(undefined);
    try {
      const draft: ConfigDraft = {
        mode,
        baseRevision: fields.baseRevision,
        depositEnabled: fields.depositEnabled,
        feeRateTenthsBps: fields.chargeFee ? Math.round(fields.feePercent! * 1000) : null,
        announcement: fields.announcement.trim(),
      };
      await submit('/config', staff.csrfToken, draft);
      close(true);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setWriting(false);
    }
  }

  return <Modal title="新建配置草稿" open onCancel={() => { if (!writing) close(); }} onOk={() => void save()} cancelText="取消"
    okText="提交审批" confirmLoading={writing} okButtonProps={{ disabled: !fields || !validFee || !validAnnouncement }} closable={!writing} keyboard={!writing}
    cancelButtonProps={{ disabled: writing }} mask={{ closable: !writing }}>
    <Form layout="vertical" disabled={writing} className="config-form">
      <Form.Item label="网络">
        <Select aria-label="草稿网络" virtual={false} options={selectableNetworks} value={mode} onChange={value => {
          setFields(undefined); setReadError(undefined); setProblem(undefined); setMode(value as Mode);
        }} />
      </Form.Item>
      {readError && <Alert showIcon type="error" message={readError}
        action={<Button size="small" onClick={() => { setReadError(undefined); setReadRevision(previous => previous + 1); }}>重试</Button>} />}
      {!fields && !readError && <Skeleton active paragraph={{ rows: 4 }} title={false} />}
      {fields && <>
        <Form.Item label="开放站内充值">
          <Switch aria-label="开放站内充值" checked={fields.depositEnabled} onChange={depositEnabled => patchFields({ depositEnabled })} />
        </Form.Item>
        <Form.Item label="Sprout 服务费">
          <div className="fee-field">
            <Switch aria-label="启用 Sprout 服务费" checked={fields.chargeFee} onChange={chargeFee => patchFields({ chargeFee })} />
            {fields.chargeFee && <InputNumber aria-label="服务费率百分比" value={fields.feePercent}
              min={0.001} max={0.1} step={0.001} precision={3} suffix="%"
              onChange={feePercent => patchFields({ feePercent: feePercent == null ? null : Number(feePercent) })} />}
          </div>
        </Form.Item>
        <Form.Item label="交易页提示">
          <Input.TextArea rows={3} count={{ max: announcementBytes, strategy: utf8Length, show: ({ count, maxLength }) => count + ' / ' + maxLength + ' 字节' }}
            aria-label="交易页提示" value={fields.announcement}
            placeholder="填写交易页横幅提示" onChange={event => patchFields({ announcement: event.currentTarget.value })} />
        </Form.Item>
      </>}
      {problem && <Alert showIcon type="error" message={problem} />}
    </Form>
  </Modal>;
}

function canPublish(staff: Staff, config: ConfigRevision) {
  if (config.status !== 'draft') return false;
  if (config.mode === 'testnet') return staff.role !== 'support';
  return (staff.role === 'approver' || staff.role === 'superadmin') && staff.subject !== config.createdBy;
}

function RevisionModal({ config, staff, close }: { config: ConfigRevision; staff: Staff; close: CloseAction }) {
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const publish = canPublish(staff, config);
  async function approve() {
    if (!publish || writing) return;
    setWriting(true);
    setProblem(undefined);
    try {
      await submit('/config/' + encodeURIComponent(config.id) + '/publish', staff.csrfToken);
      close(true);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setWriting(false);
    }
  }
  return <Modal title={publish ? '审批配置' : '配置详情'} open onCancel={() => { if (!writing) close(); }} onOk={() => void approve()}
    footer={publish ? undefined : <Button onClick={() => close()}>关闭</Button>} okText="批准发布" cancelText="取消"
    confirmLoading={writing} closable={!writing} keyboard={!writing} cancelButtonProps={{ disabled: writing }} mask={{ closable: !writing }}>
    <Descriptions column={1} size="small" className="detail-descriptions" items={[
      { key: 'mode', label: '网络', children: <Network mode={config.mode} /> },
      { key: 'revision', label: '版本', children: config.revision },
      { key: 'baseRevision', label: '基于版本', children: config.baseRevision || '—' },
      { key: 'deposit', label: '站内充值', children: config.depositEnabled ? '开放' : '关闭' },
      { key: 'fee', label: 'Sprout 服务费率', children: feeLabel(config.feeRateTenthsBps) },
      { key: 'announcement', label: '交易页提示', children: <span className="preserve-text">{config.announcement || '—'}</span> },
      { key: 'creator', label: '创建人', children: <Identifier value={config.createdBy} name={config.createdByName} full /> },
      { key: 'approver', label: '审批人', children: <Identifier value={config.approvedBy} name={config.approvedByName} full /> },
      { key: 'published', label: '生效时间', children: <Time value={config.publishedAt} /> },
    ]} />
    {publish && <Alert type={config.mode === 'mainnet' ? 'warning' : 'info'} showIcon
      message={`批准后，${networkName(config.mode)}将使用此版本。`} />}
    {problem && <Alert showIcon type="error" message={problem} />}
  </Modal>;
}

function PauseModal({ staff, initialMode, close }: { staff: Staff; initialMode: Mode; close: CloseAction }) {
  const [mode, setMode] = useState(initialMode);
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState<string>();
  async function pause() {
    if (writing) return;
    setWriting(true);
    setProblem(undefined);
    try {
      await submit('/config/pause', staff.csrfToken, { mode });
      close(true);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setWriting(false);
    }
  }
  return <Modal title="暂停站内充值" open onCancel={() => { if (!writing) close(); }} onOk={() => void pause()} okButtonProps={{ danger: true }}
    okText={`暂停${networkName(mode)}充值`} cancelText="取消" confirmLoading={writing} closable={!writing} keyboard={!writing}
    cancelButtonProps={{ disabled: writing }} mask={{ closable: !writing }}>
    <Form layout="vertical" disabled={writing} className="config-form">
      <Form.Item label="网络">
        <Select aria-label="暂停充值网络" virtual={false} options={selectableNetworks} value={mode} onChange={value => setMode(value as Mode)} />
      </Form.Item>
      <Alert type="warning" showIcon message="已提交的充值继续追踪。用户仍可提现、撤单和只减仓。" />
      {problem && <Alert showIcon type="error" message={problem} />}
    </Form>
  </Modal>;
}
