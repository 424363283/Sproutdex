import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, Button, Input, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { ChevronLeft, ChevronRight, History, RefreshCw, SearchX, UsersRound, type LucideIcon } from 'lucide-react';
import { errorText, readPage, type AuditEntry, type Filter, type Mode, type WalletUser } from './api';
import { OpsEmptyState } from './empty-state';

const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const evidenceClock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai' });

export const networks = [{ label: '全部网络', value: '' }, { label: '主网', value: 'mainnet' }, { label: '测试网', value: 'testnet' }];
export const networkName = (mode: Mode) => mode === 'mainnet' ? '主网' : '测试网';

export function Time({ value, seconds = false }: { value?: string; seconds?: boolean }) {
  if (!value) return '—';
  const date = new Date(value);
  return isNaN(date.getTime()) ? '—' : <time dateTime={value} title="北京时间">{(seconds ? evidenceClock : clock).format(date)}</time>;
}

export function Network({ mode }: { mode?: Mode }) {
  if (!mode) return '—';
  return <Tag className={`network-tag network-${mode}`}>{networkName(mode)}</Tag>;
}

export function Identifier({ value, name, full = false }: { value?: string; name?: string; full?: boolean }) {
  if (!value) return '—';
  const displayName = name?.trim();
  const label = displayName || (full || value.length < 20 ? value : value.slice(0, 8) + '…' + value.slice(-6));
  return <Typography.Text className={displayName ? 'identifier-name' : 'identifier'}
    title={value} copyable={{ text: value, tooltips: ['复制', '已复制'] }}>{label}</Typography.Text>;
}

export function useList<T>(path: string, initial: Filter) {
  const [filters, setFilters] = useState(initial);
  const [cursors, setCursors] = useState(['']);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ key: string; items: T[]; nextCursor?: string; error?: string }>();
  const cursor = cursors[cursors.length - 1] ?? '';
  const key = JSON.stringify([path, filters, cursor, reload]);

  useEffect(() => {
    const controller = new AbortController();
    void readPage<T>(path, filters, cursor, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({ ...page, key, items: page.items ?? [] });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ key, items: [], error: errorText(error) });
    });
    return () => controller.abort();
  }, [path, filters, cursor, key]);

  const page = result?.key === key ? result : undefined;
  return {
    items: page?.items ?? [],
    loading: !page,
    error: page?.error,
    filters,
    setFilter(name: string, value: string) {
      setCursors(['']);
      setFilters(previous => previous[name] === value ? previous : { ...previous, [name]: value });
    },
    refresh() { setReload(number => number + 1); },
    pageNumber: cursors.length,
    previous: cursors.length > 1 ? () => setCursors(previous => previous.slice(0, -1)) : undefined,
    next: page?.nextCursor ? () => setCursors(previous => [...previous, page.nextCursor!]) : undefined,
  };
}

type ListState = Pick<ReturnType<typeof useList<unknown>>, 'pageNumber' | 'loading' | 'error' | 'previous' | 'next' | 'refresh'>;

export function Toolbar({ children, refresh, loading, actions }: { children: ReactNode; refresh: () => void; loading: boolean; actions?: ReactNode }) {
  return <div className="list-toolbar">
    <div className="list-filters">{children}</div>
    <div className="list-actions">
      <Tooltip title="刷新">
        <Button aria-label="刷新" icon={<RefreshCw size={15} />} disabled={loading} onClick={refresh} />
      </Tooltip>
      {actions}
    </div>
  </div>;
}

export function Search({ placeholder, defaultValue, onSearch }: { placeholder: string; defaultValue?: string; onSearch: (query: string) => void }) {
  return <Input.Search className="list-search" aria-label={placeholder} placeholder={placeholder} defaultValue={defaultValue}
    allowClear maxLength={128} onSearch={value => onSearch(value.trim())} />;
}

export function Results({ list, children }: { list: ListState; children: ReactNode }) {
  return <>
    {list.error && <Alert type="error" showIcon message={list.error} className="list-error"
      action={<Button size="small" onClick={list.refresh}>重试</Button>} />}
    {children}
    <div className="list-footer">
      <span>第 {list.pageNumber} 页</span>
      <div className="list-pagination">
        <Button aria-label="上一页" disabled={list.loading || !list.previous} onClick={list.previous} icon={<ChevronLeft size={15} />} />
        <Button aria-label="下一页" disabled={list.loading || !list.next} onClick={list.next} icon={<ChevronRight size={15} />} />
      </div>
    </div>
  </>;
}

export function listEmpty(list: Pick<ListState, 'loading' | 'error'> & { filters: Filter },
  title: string, icon: LucideIcon, description?: string) {
  if (list.loading) return <div className="ops-empty-reserve" aria-hidden="true" />;
  if (list.error) return null;
  if (Object.values(list.filters).some(Boolean)) {
    return <OpsEmptyState icon={SearchX} title="没有符合筛选条件的记录" description="可调整搜索词或筛选条件后再试。" />;
  }
  return <OpsEmptyState icon={icon} title={title} description={description} />;
}

export function UsersPage({ onOpenWallet }: { onOpenWallet: (user: WalletUser) => void }) {
  const list = useList<WalletUser>('/users', { q: '', mode: '' });
  const columns = useMemo(() => [
    { title: '钱包地址', key: 'address', render: (_: unknown, user: WalletUser) => <Identifier value={user.address} /> },
    { title: '网络', key: 'mode', width: 100, render: (_: unknown, user: WalletUser) => <Network mode={user.mode} /> },
    { title: '验证时间', key: 'createdAt', render: (_: unknown, user: WalletUser) => <Time value={user.createdAt} /> },
    { title: '最近活跃', key: 'lastSeenAt', render: (_: unknown, user: WalletUser) => <Time value={user.lastSeenAt} /> },
    { title: '操作', key: 'actions', width: 140,
      render: (_: unknown, user: WalletUser) => <Button type="link" onClick={() => onOpenWallet(user)}>查看充提</Button> },
  ], [onOpenWallet]);
  return <section className="data-card" aria-label="已验证的钱包用户">
    <Toolbar refresh={list.refresh} loading={list.loading}>
      <Search placeholder="按钱包地址搜索" onSearch={query => list.setFilter('q', query)} />
      <Select aria-label="网络" virtual={false} options={networks} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
    </Toolbar>
    <Results list={list}>
      <Table rowKey="id" columns={columns} dataSource={list.items} size="middle" pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无已验证的钱包', UsersRound) }} scroll={{ x: 760 }} />
    </Results>
  </section>;
}

const auditActions: Record<string, string> = {
  'login': '管理员登录',
  'logout': '管理员退出',
  invite_staff: '邀请管理员',
  enroll_staff: '启用管理员账号',
  assign_staff_role: '分配管理员角色',
  revoke_staff_role: '停用管理员角色',
  create_config_draft: '创建配置草稿',
  publish_config: '发布配置',
  pause_deposits: '暂停站内入金',
  add_transfer_note: '添加充提备注',
  create_announcement: '创建公告草稿',
  edit_announcement: '编辑公告草稿',
  publish_announcement: '发布公告',
  withdraw_announcement: '撤下公告',
  send_inbox_message: '发送站内信',
  publish_event_rules: '发布事件合约规则',
  publish_event_risk: '发布事件合约风控',
  release_event_risk: '解除事件合约开单暂停',
  publish_partner_policy: '发布代理佣金计划',
  review_partner: '审核代理状态',
  fund_demo_partners: '补充代理模拟预算',
};

export function AuditPage() {
  const list = useList<AuditEntry>('/audit', { mode: '', q: '' });
  return <section className="data-card" aria-label="运营操作记录">
    <Toolbar refresh={list.refresh} loading={list.loading}>
      <Search placeholder="搜索操作人或记录" onSearch={query => list.setFilter('q', query)} />
      <Select aria-label="网络" virtual={false} options={networks} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
    </Toolbar>
    <Results list={list}>
      <Table<AuditEntry> rowKey="id" dataSource={list.items} size="middle" pagination={false} loading={list.loading}
        locale={{ emptyText: listEmpty(list, '暂无审计记录', History) }} scroll={{ x: 740 }} columns={[
          { title: '时间', key: 'time', width: 175, render: (_, entry) => <Time value={entry.createdAt} /> },
          { title: '网络', key: 'mode', width: 90, render: (_, entry) => <Network mode={entry.mode} /> },
          { title: '操作', key: 'action', render: (_, entry) => auditActions[entry.action] ?? entry.action },
          { title: '操作人', key: 'subject', render: (_, entry) => <Identifier value={entry.subject} name={entry.subjectName} /> },
          { title: '关联记录', key: 'resource', render: (_, entry) => <Identifier value={entry.resource} /> },
        ]} />
    </Results>
  </section>;
}
