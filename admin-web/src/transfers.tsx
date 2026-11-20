import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Input, Select, Skeleton, Table, Tag } from 'antd';
import { ArrowDownToLine, ArrowUpFromLine, ClipboardList, NotebookPen } from 'lucide-react';
import { errorText, readFundingStats, readTransfer, submit, type FundingStats, type Mode, type Staff, type Transfer, type TransferDirection, type TransferStatus } from './api';
import { OpsEmptyState } from './empty-state';
import { Identifier, Network, Results, Search, Time, Toolbar, listEmpty, networks, useList } from './lists';

const statusDetails: Record<TransferStatus, { title: string; color: string }> = {
  submitted: { title: '已提交', color: 'default' },
  source_confirmed: { title: '源链已确认', color: 'blue' },
  bridging: { title: '跨链处理中', color: 'processing' },
  credited: { title: '已到账', color: 'success' },
  needs_review: { title: '待核查', color: 'warning' },
  failed: { title: '失败', color: 'error' },
};
const statusOptions = [{ label: '全部状态', value: '' },
  ...Object.entries(statusDetails).map(([value, details]) => ({ value, label: details.title }))];
const directionOptions = [{ value: '', label: '全部方向' }, { value: 'deposit', label: '充值' }, { value: 'withdrawal', label: '提现' }];

function Status({ status }: { status: TransferStatus }) {
  const details = statusDetails[status];
  return <Tag color={details?.color}>{details?.title ?? '状态待确认'}</Tag>;
}

function Direction({ direction }: { direction: TransferDirection }) {
  return direction === 'deposit'
    ? <span className="transfer-direction direction-deposit"><ArrowDownToLine size={14} /> 充值</span>
    : <span className="transfer-direction"><ArrowUpFromLine size={14} /> 提现</span>;
}

const amount = (value?: string) => value ? <span className="amount">{value} <small>USDC</small></span> : '—';

export function TransfersPage({ staff, initialQuery, initialMode }: { staff: Staff; initialQuery: string; initialMode: Mode | '' }) {
  const list = useList<Transfer>('/transfers', { q: initialQuery, mode: initialMode, direction: '', status: '' });
  const [opened, setOpened] = useState<Transfer>();
  const [refreshStats, setRefreshStats] = useState(0);
  const mode = list.filters.mode as Mode | '';
  return <>
    <FundingSummary mode={mode} revision={refreshStats} />
    <section className="data-card" aria-label="链上充提流水">
    <Toolbar refresh={() => { list.refresh(); setRefreshStats(previous => previous + 1); }} loading={list.loading}>
      <Search placeholder="搜索钱包地址或交易哈希" defaultValue={initialQuery} onSearch={query => list.setFilter('q', query)} />
      <Select aria-label="网络" virtual={false} options={networks} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
      <Select aria-label="方向" virtual={false} options={directionOptions} value={list.filters.direction} onChange={value => list.setFilter('direction', value)} />
      <Select aria-label="状态" virtual={false} options={statusOptions} value={list.filters.status} onChange={value => list.setFilter('status', value)} />
    </Toolbar>
    <Results list={list}>
      <Table<Transfer> rowKey="id" dataSource={list.items} size="middle" pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无充提记录', ClipboardList) }} scroll={{ x: 1050 }} columns={[
          { title: '方向', key: 'direction', width: 100, render: (_, item) => <Direction direction={item.direction} /> },
          { title: '网络', key: 'mode', width: 80, render: (_, item) => <Network mode={item.mode} /> },
          { title: '钱包地址', key: 'address', render: (_, item) => <Identifier value={item.address} /> },
          { title: '金额', key: 'amount', width: 150, render: (_, item) => amount(item.amount) },
          { title: '状态', key: 'status', width: 135, render: (_, item) => <Status status={item.status} /> },
          { title: '更新时间', key: 'time', width: 167, render: (_, item) => <Time value={item.updatedAt} /> },
          { title: '操作', key: 'actions', width: 100, render: (_, item) => <Button type="link" onClick={() => setOpened(item)}>详情</Button> },
        ]} />
    </Results>
    {opened && <TransferDetails key={opened.id} initial={opened} staff={staff} close={() => setOpened(undefined)} />}
    </section>
  </>;
}

function FundingSummary({ mode, revision }: { mode: Mode | ''; revision: number }) {
  const [result, setResult] = useState<{ mode: typeof mode; stats: FundingStats }>();
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => {
      if (document.hidden) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      void readFundingStats(mode, signal).then(stats => {
        if (!signal.aborted) setResult({ mode, stats });
      }).catch(() => {
        if (!controller.signal.aborted) setResult(undefined);
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [mode, revision]);
  if (!result || result.mode !== mode) return null;
  const { queued, needsReview, oldestPendingAt } = result.stats;
  return <section className="funding-summary" aria-label="充提监控">
    <dl>
      <div><dt>处理中</dt><dd className="amount">{queued}</dd></div>
      <div><dt>待核查</dt><dd className={needsReview ? 'amount needs-review' : 'amount'}>{needsReview}</dd></div>
      <div><dt>最早待处理</dt><dd><Time value={oldestPendingAt ?? undefined} /></dd></div>
    </dl>
  </section>;
}

const evidenceLabels = {
  sourceHash: '来源交易',
  sourceBlockHash: '来源区块',
  destinationBlockHash: '目的区块',
  forwardTxHash: '转发交易',
  messageNonce: '跨链消息编号',
  coreLedgerHash: '协议流水',
  sourceLogIndex: '来源日志索引',
  nextBlock: '下一扫描区块',
  reason: '状态代码',
} satisfies Record<keyof NonNullable<Transfer['evidence']>, string>;

function Evidence({ evidence, show }: { evidence: NonNullable<Transfer['evidence']>; show: boolean }) {
  const items = (Object.keys(evidenceLabels) as (keyof typeof evidenceLabels)[]).flatMap(key => {
    const value = evidence[key];
    return typeof value === 'string' || typeof value === 'number'
      ? [{ key, label: evidenceLabels[key], children: <Identifier value={String(value)} full /> }] : [];
  });
  return items.length ? <details className="transfer-evidence" open={show || undefined}>
    <summary>链上核对证据</summary>
    <Descriptions column={1} size="small" className="detail-descriptions" items={items} />
  </details> : null;
}

function TransferDetails({ initial, staff, close }: { initial: Transfer; staff: Staff; close: () => void }) {
  const [details, setDetails] = useState<Transfer>(initial);
  const [checked, setChecked] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void readTransfer(initial.id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDetails(result);
      setChecked(true);
      setReadError(undefined);
    }).catch(error => {
      if (!controller.signal.aborted) setReadError(errorText(error));
    });
    return () => controller.abort();
  }, [initial.id, revision]);

  async function addNote() {
    const text = note.trim();
    if (!text || sending) return;
    setSending(true);
    setProblem(undefined);
    try {
      await submit('/transfers/' + encodeURIComponent(details.id) + '/notes', staff.csrfToken, { text });
      setNote('');
      setRevision(previous => previous + 1);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setSending(false);
    }
  }

  return <Drawer title="充提详情" size={580} open onClose={close} rootClassName="transfer-drawer"
    extra={<Status status={details.status} />}>
    <Descriptions column={1} size="small" className="detail-descriptions" items={[
      { key: 'mode', label: '网络', children: <Network mode={details.mode} /> },
      { key: 'direction', label: '方向', children: <Direction direction={details.direction} /> },
      { key: 'address', label: '钱包', children: <Identifier value={details.address} full /> },
      { key: 'amount', label: '金额', children: amount(details.amount) },
      { key: 'received', label: '到账金额', children: amount(details.receivedAmount) },
      { key: 'source', label: '来源交易', children: <Identifier value={details.sourceTxHash} full /> },
      { key: 'destination', label: '目的链交易', children: <Identifier value={details.destinationTxHash} full /> },
      { key: 'nonce', label: '提现 nonce', children: details.coreNonce ?? '—' },
      { key: 'created', label: '发起时间', children: <Time value={details.createdAt} /> },
      { key: 'updated', label: '更新时间', children: <Time value={details.updatedAt} /> },
      { key: 'id', label: '记录编号', children: <Identifier value={details.id} full /> },
    ]} />
    {details.evidence && <Evidence evidence={details.evidence} show={details.status === 'needs_review'} />}
    <section className="note-section">
      <h2>客服备注</h2>
      {readError && <Alert showIcon type="warning" message={readError} action={<Button size="small" onClick={() => setRevision(previous => previous + 1)}>重试</Button>} />}
      {!checked && !readError && <Skeleton active paragraph={{ rows: 1 }} title={false} />}
      {checked && (!details.notes?.length ? <OpsEmptyState compact icon={NotebookPen} title="暂无客服备注" /> : <ul className="note-list">
        {details.notes.map((item, index) => <li key={item.createdAt + '/' + index}>
          <div className="note-meta"><span>{item.subject}</span><Time value={item.createdAt} /></div>
          <p>{item.text}</p>
        </li>)}
      </ul>)}
      <Input.TextArea rows={3} maxLength={500} showCount aria-label="添加客服备注" value={note}
        placeholder="记录核查信息" onChange={event => setNote(event.currentTarget.value)} />
      {problem && <Alert showIcon type="error" message={problem} />}
      <Button type="primary" loading={sending} disabled={!note.trim()} onClick={() => void addNote()}>添加备注</Button>
    </section>
  </Drawer>;
}
