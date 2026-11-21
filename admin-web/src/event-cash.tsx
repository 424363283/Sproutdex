import { useEffect, useState } from 'react';
import { Alert, Button, Modal, Space, Table, Tabs, Tag, Typography } from 'antd';
import { errorText, readEventCashHealth, readPage, submit, type Page, type Staff } from './api';
import EventsPage from './events';
import EventRiskPage from './event-risk';

type CustodyHealth = {
  network: 'mainnet' | 'testnet'; address: string; healthy: boolean; checkedAt: string | null; observed: string;
  expected: string; unallocated: string; reserve: string; reserved: string; maxTransfer: string; maxCustody: string;
};
type Withdrawal = {
  id: string; amount: string; wallet: string; hash?: string; createdAt: string;
  state: 'pending' | 'prepared' | 'approved' | 'confirmed' | 'rejected';
  preparedBy?: string; approvedBy?: string; action?: {
    type: string; hyperliquidChain: string; token: string; sourceDex: string; destinationDex: string;
    amount: string; destination: string; fromSubAccount: string; nonce: number;
  };
};
type Operation = 'prepare' | 'approve' | 'reject';
const statuses = { pending: '待初审', prepared: '待复核', approved: '待链上确认', confirmed: '已确认', rejected: '已退回' };
const actions = { prepare: '初审通过', approve: '复核并生成出款指令', reject: '拒绝并退回余额' };
const path = '/real-events/cash/withdrawals';

function CustodyPage({ staff }: { staff: Staff }) {
  const [health, setHealth] = useState<CustodyHealth>();
  const [page, setPage] = useState<Page<Withdrawal>>();
  const [cursor, setCursor] = useState('');
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [mutationError, setMutationError] = useState('');
  const [instruction, setInstruction] = useState<Withdrawal>();
  const [busy, setBusy] = useState('');
  const [modal, modalHolder] = Modal.useModal();

  useEffect(() => {
    let controller: AbortController | undefined;

    function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void Promise.all([
        readEventCashHealth<CustodyHealth>(request.signal),
        readPage<Withdrawal>(path, {}, cursor, request.signal),
      ]).then(([state, rows]) => {
        if (request.signal.aborted) return;
        setHealth(state);
        setPage(rows);
        setLoadError('');
      }).catch(error => {
        if (!request.signal.aborted) setLoadError(errorText(error));
      });
    }

    refresh();
    const timer = window.setInterval(refresh, 8000);
    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, [cursor, revision]);

  function review(row: Withdrawal, operation: Operation) {
    modal.confirm({
      title: actions[operation],
      content: <Space direction="vertical">
        <span>提现 #{row.id} · {row.amount} USDC</span>
        <Typography.Text code copyable>{row.wallet}</Typography.Text>
      </Space>,
      okText: '确认', cancelText: '取消', okButtonProps: { danger: operation === 'reject' },
      onOk: async () => {
        setBusy(row.id);
        setMutationError('');
        try {
          await submit(path + '/' + row.id + '/' + operation, staff.csrfToken, {});
        } catch (error) {
          setMutationError(errorText(error));
        } finally {
          setRevision(value => value + 1);
          setBusy('');
        }
      },
    });
  }

  const operator = staff.role === 'operator' || staff.role === 'superadmin';
  const approver = staff.role === 'approver' || staff.role === 'superadmin';
  const unit = staff.eventsCashNetwork === 'testnet' ? '测试 USDC' : 'USDC';
  const canExport = health?.healthy && !loadError;
  const action = canExport ? page?.items.find(item => item.id === instruction?.id)?.action : undefined;
  const manifest = health && action && instruction ? JSON.stringify({ sourceWallet: health.address, withdrawalId: instruction.id, action }, null, 2) : '';

  return <>
    {modalHolder}
    {loadError && <Alert showIcon type="error" title={loadError} />}
    {mutationError && <Alert showIcon type="error" title={mutationError} />}
    <section className="data-card event-cash-summary">
      <div className="event-cash-toolbar">
        <Tag color={staff.eventsCashNetwork === 'mainnet' ? 'green' : 'blue'}>{staff.eventsCashNetwork === 'mainnet' ? 'HyperCore 主网' : 'HyperCore 测试网'}</Tag>
        <Tag color={health?.healthy && !loadError ? 'green' : 'orange'}>{health?.healthy && !loadError ? '对账通过' : '待对账'}</Tag>
        {health?.checkedAt && <time>{new Date(health.checkedAt).toLocaleString('zh-CN')}</time>}
        <Button size="small" onClick={() => setRevision(value => value + 1)}>刷新</Button>
      </div>
      <dl>
        <div><dt>托管余额</dt><dd>{health?.observed ?? '—'} {unit}</dd></div>
        <div><dt>账本应有</dt><dd>{health?.expected ?? '—'} {unit}</dd></div>
        <div><dt>待认领资金</dt><dd>{health?.unallocated ?? '—'} {unit}</dd></div>
        <div><dt>可用赔付储备</dt><dd>{health?.reserve ?? '—'} {unit}</dd></div>
        <div><dt>已锁定赔付</dt><dd>{health?.reserved ?? '—'} {unit}</dd></div>
        <div><dt>单笔上限 / 托管上限</dt><dd>{health ? health.maxTransfer + ' / ' + health.maxCustody : '—'} {unit}</dd></div>
      </dl>
    </section>
    <section className="data-card" aria-label="提现复核">
      <Table<Withdrawal> rowKey="id" loading={!page && !loadError} dataSource={page?.items} pagination={false}
        scroll={{ x: 950 }} columns={[
          { title: '提现编号', dataIndex: 'id' },
          { title: '原路收款钱包', dataIndex: 'wallet', render: (wallet: string) =>
            <Typography.Text copyable={{ text: wallet }}>{wallet.slice(0, 10)}…{wallet.slice(-6)}</Typography.Text> },
          { title: '金额', dataIndex: 'amount', render: (value: string) => value + ' ' + unit },
          { title: '状态', dataIndex: 'state', render: (state: Withdrawal['state']) =>
            <Tag color={state === 'confirmed' ? 'green' : state === 'approved' ? 'blue' : undefined}>{statuses[state]}</Tag> },
          { title: '申请时间', dataIndex: 'createdAt', render: (value: string) => new Date(value).toLocaleString('zh-CN') },
          { title: '经手记录', key: 'audit', render: (_, row) => <Space size={0} direction="vertical">
            {row.preparedBy && <Typography.Text type="secondary">初审 {row.preparedBy}</Typography.Text>}
            {row.approvedBy && <Typography.Text type="secondary">复核 {row.approvedBy}</Typography.Text>}
            {row.hash && <Typography.Text copyable={{ text: row.hash }}>链上 {row.hash.slice(0, 10)}…</Typography.Text>}
          </Space> },
          { title: '处理', key: 'review', render: (_, row) => <Space wrap>
            {operator && row.state === 'pending' && <Button size="small" loading={busy === row.id}
              onClick={() => review(row, 'prepare')}>初审</Button>}
            {approver && row.state === 'prepared' && <Button size="small" loading={busy === row.id}
              disabled={!health?.healthy || Boolean(loadError) || row.preparedBy === staff.subject}
              onClick={() => review(row, 'approve')}>复核</Button>}
            {approver && (row.state === 'pending' || row.state === 'prepared') && <Button size="small" danger
              loading={busy === row.id} onClick={() => review(row, 'reject')}>退回</Button>}
            {row.action && canExport && <Button size="small" onClick={() => setInstruction(row)}>查看出款指令</Button>}
          </Space> },
        ]} />
      <div className="event-cash-toolbar">
        {cursor && <Button size="small" onClick={() => setCursor('')}>最新记录</Button>}
        {page?.nextCursor && <Button size="small" onClick={() => setCursor(page.nextCursor!)}>更早记录</Button>}
      </div>
    </section>
    <Modal title="HyperCore 出款指令" open={Boolean(instruction)} onCancel={() => setInstruction(undefined)} footer={null}>
      {manifest ? <>
        <p>在独立出款环境核对审批记录后，使用指定托管钱包签名。请原样提交指令中的 nonce。</p>
        <Typography.Paragraph copyable={{ text: manifest }}><pre className="event-cash-manifest">{manifest}</pre></Typography.Paragraph>
      </> : <p>出款指令当前不可用。请核对对账状态、审批时间和链上结果。</p>}
    </Modal>
  </>;
}

export default function EventCashPage({ staff }: { staff: Staff }) {
  return <Tabs items={[
    { key: 'custody', label: '对账与提现', children: <CustodyPage staff={staff} /> },
    { key: 'rules', label: '交易规则', children: <EventsPage staff={staff} namespace="real-events" /> },
    { key: 'risk', label: '风控', children: <EventRiskPage staff={staff} namespace="real-events" /> },
  ]} />;
}
