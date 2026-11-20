import { useState, type ReactNode } from 'react';
import { Alert, App, Button, Form, Input, Modal, Select, Space, Table, Tag } from 'antd';
import { Mail, Megaphone, Plus, Send } from 'lucide-react';
import { errorText, submit, type Mode, type Staff } from './api';
import { Identifier, Network, Results, Search, Time, Toolbar, listEmpty, useList } from './lists';

const modes = [{ value: 'testnet', label: '测试网' }, { value: 'mainnet', label: '正式网' }];
const modeFilters = [{ value: '', label: '全部网络' }, ...modes];
const audiences = [{ value: 'all', label: '全体已验证用户' }, { value: 'wallet', label: '指定钱包' }];
const statusNames = { draft: '草稿', published: '已发布', withdrawn: '已撤下' };
const byteCount = (value: string) => new TextEncoder().encode(value).length;
type NoticeFields = { mode: Mode; title: string; body: string };
type Announcement = NoticeFields & {
  id: string; revision: number; status: keyof typeof statusNames;
  hasChanges: boolean; updatedAt: string; publishedAt?: string;
};
type Target = 'all' | 'wallet';
type MessageFields = NoticeFields & { audience: Target; address?: string };
type SentMessage = MessageFields & { id: string; sentAt: string; createdBy: string };

function TextFields({ lockMode = false }: { lockMode?: boolean }) {
  return <>
    <Form.Item name="mode" label="网络" rules={[{ required: true }]}>
      <Select options={modes} disabled={lockMode} placeholder="选择发布网络" />
    </Form.Item>
    <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, max: 120 }]}>
      <Input maxLength={120} showCount placeholder="输入标题" />
    </Form.Item>
    <Form.Item name="body" label="正文" rules={[
      { required: true, whitespace: true },
      { validator: async (_, value: string | undefined) => {
        if (value && byteCount(value.trim()) > 4096) throw new Error('正文不能超过 4096 字节。');
      } },
    ]}>
      <Input.TextArea rows={6} count={{ max: 4096, strategy: byteCount }} placeholder="输入正文" />
    </Form.Item>
  </>;
}

function NoticePreview({ item, children }: { item: NoticeFields; children?: ReactNode }) {
  return <article className="ops-notice-preview">
    <Space wrap><Network mode={item.mode} />{children}</Space>
    <h3>{item.title}</h3>
    <p>{item.body}</p>
  </article>;
}

type AnnouncementDialog = { kind: 'edit'; item?: Announcement } | { kind: 'publish' | 'withdraw'; item: Announcement };

export function AnnouncementsPage({ staff }: { staff: Staff }) {
  const list = useList<Announcement>('/announcements', { mode: '' });
  const [dialog, setDialog] = useState<AnnouncementDialog>();
  const { message } = App.useApp();
  function saved(text: string) {
    setDialog(undefined);
    list.refresh();
    void message.success(text);
  }
  return <section className="data-card" aria-label="公告管理">
    <Toolbar refresh={list.refresh} loading={list.loading} actions={<Button type="primary" icon={<Plus size={16} />}
      onClick={() => setDialog({ kind: 'edit' })}>创建公告</Button>}>
      <Select aria-label="网络" options={modeFilters} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
    </Toolbar>
    <Results list={list}>
      <Table<Announcement> rowKey="id" dataSource={list.items} size="middle" pagination={false} loading={list.loading}
        scroll={{ x: 760 }} locale={{ emptyText: listEmpty(list, '暂无公告', Megaphone, '可通过「创建公告」填写第一条草稿。') }} columns={[
          { title: '标题', dataIndex: 'title', ellipsis: true },
          { title: '网络', width: 95, render: (_, item) => <Network mode={item.mode} /> },
          { title: '状态', width: 150, render: (_, item) => <Space size={4} wrap>
            <Tag color={item.status === 'published' ? 'success' : undefined}>{statusNames[item.status]}</Tag>
            {item.status === 'published' && item.hasChanges && <Tag color="warning">草稿待发布</Tag>}
          </Space> },
          { title: '最近编辑', width: 160, render: (_, item) => <Time value={item.updatedAt} /> },
          { title: '操作', width: 235, render: (_, item) => <Space size={0}>
            <Button type="link" onClick={() => setDialog({ kind: 'edit', item })}>编辑</Button>
            <Button type="link" onClick={() => setDialog({ kind: 'publish', item })}>
              {item.status === 'published' && !item.hasChanges ? '查看' : '预览发布'}
            </Button>
            {item.status === 'published' && <Button type="link" danger onClick={() => setDialog({ kind: 'withdraw', item })}>撤下</Button>}
          </Space> },
        ]} />
    </Results>
    {dialog && <AnnouncementModal dialog={dialog} staff={staff} onClose={() => setDialog(undefined)} onSaved={saved} />}
  </section>;
}

function AnnouncementModal({ dialog, staff, onClose, onSaved }: {
  dialog: AnnouncementDialog; staff: Staff; onClose: () => void; onSaved: (text: string) => void;
}) {
  const [form] = Form.useForm<NoticeFields>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const item = dialog.item;
  const editing = dialog.kind === 'edit';
  const withdrawing = dialog.kind === 'withdraw';
  const viewOnly = dialog.kind === 'publish' && dialog.item.status === 'published' && !dialog.item.hasChanges;
  async function send(values?: NoticeFields) {
    if (pending) return;
    setPending(true);
    setProblem(undefined);
    try {
      if (values) {
        await submit(item ? '/announcements/' + item.id : '/announcements', staff.csrfToken,
          { mode: values.mode, title: values.title, body: values.body, revision: item?.revision ?? 0 }, item ? 'PATCH' : 'POST');
        onSaved('草稿已保存');
      } else if (item) {
        const path = '/announcements/' + item.id + (withdrawing ? '/withdraw' : '/publish');
        await submit(path, staff.csrfToken, { revision: item.revision });
        onSaved(withdrawing ? '公告已撤下' : '公告已发布');
      }
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }

  return <Modal open width={540} title={editing ? (item ? '编辑公告草稿' : '创建公告')
    : withdrawing ? '撤下公告' : viewOnly ? '公告详情' : '预览发布'} cancelText="取消"
    okText={editing ? '保存草稿' : withdrawing ? '确认撤下' : '确认发布'}
    footer={viewOnly ? <Button onClick={onClose}>关闭</Button> : undefined}
    confirmLoading={pending} closable={!pending} keyboard={!pending}
    onCancel={() => { if (!pending) onClose(); }} onOk={() => { if (editing) form.submit(); else void send(); }}
    okButtonProps={{ danger: withdrawing }} cancelButtonProps={{ disabled: pending }}>
    {editing ? <Form form={form} layout="vertical" requiredMark={false} initialValues={item} onFinish={value => void send(value)}>
      <TextFields lockMode={Boolean(item)} />
    </Form> : item && (withdrawing ? <section className="ops-notice-preview">
      <Space><Network mode={item.mode} /><Tag color="warning">撤下当前发布版本</Tag></Space>
      <p>确认后，该公告将从交易端移除，草稿仍可继续编辑。</p>
    </section> : <NoticePreview item={item}><Tag>所有访客</Tag></NoticePreview>)}
    {problem && <Alert type="error" showIcon message={problem} />}
  </Modal>;
}

export function InboxPage({ staff }: { staff: Staff }) {
  const list = useList<SentMessage>('/inbox', { mode: '', audience: '', q: '' });
  const [compose, setCompose] = useState(false);
  const [selected, setSelected] = useState<SentMessage>();
  const { message } = App.useApp();
  return <section className="data-card" aria-label="站内信发送记录">
    <Toolbar refresh={list.refresh} loading={list.loading} actions={<Button type="primary" icon={<Send size={15} />}
      onClick={() => setCompose(true)}>新建站内信</Button>}>
      <Select aria-label="网络" options={modeFilters} value={list.filters.mode} onChange={value => list.setFilter('mode', value)} />
      <Select aria-label="发送范围" options={[{ value: '', label: '全部范围' }, ...audiences]}
        value={list.filters.audience} onChange={value => list.setFilter('audience', value)} />
      <Search placeholder="按钱包地址搜索" onSearch={value => list.setFilter('q', value)} />
    </Toolbar>
    <Results list={list}>
      <Table<SentMessage> rowKey="id" dataSource={list.items} size="middle" pagination={false} loading={list.loading}
        scroll={{ x: 800 }} locale={{ emptyText: listEmpty(list, '暂无发送记录', Mail, '站内信发送后会显示在这里。') }} columns={[
          { title: '标题', dataIndex: 'title', ellipsis: true },
          { title: '网络', width: 95, render: (_, item) => <Network mode={item.mode} /> },
          { title: '发送给', width: 190, render: (_, item) => item.audience === 'wallet'
            ? <Identifier value={item.address} /> : '全体已验证用户' },
          { title: '发送时间', width: 170, render: (_, item) => <Time value={item.sentAt} /> },
          { title: '操作', width: 94, render: (_, item) => <Button type="link" onClick={() => setSelected(item)}>查看</Button> },
        ]} />
    </Results>
    {selected && <Modal open title="站内信详情" onCancel={() => setSelected(undefined)}
      footer={<Button onClick={() => setSelected(undefined)}>关闭</Button>}>
      <NoticePreview item={selected}><Recipient item={selected} /></NoticePreview>
    </Modal>}
    {compose && <ComposeMessage staff={staff} onClose={() => setCompose(false)} onSent={() => {
      setCompose(false);
      list.refresh();
      void message.success('站内信已发送');
    }} />}
  </section>;
}

function Recipient({ item }: { item: MessageFields }) {
  return item.audience === 'wallet' ? <Identifier value={item.address} full /> : <Tag>全体已验证用户</Tag>;
}

function ComposeMessage({ staff, onClose, onSent }: { staff: Staff; onClose: () => void; onSent: () => void }) {
  const [form] = Form.useForm<MessageFields>();
  const audience = Form.useWatch('audience', form);
  const [preview, setPreview] = useState<MessageFields & { requestKey: string }>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  async function send() {
    if (!preview || pending) return;
    setPending(true);
    setProblem(undefined);
    try {
      await submit('/inbox', staff.csrfToken, preview);
      onSent();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }
  return <Modal open width={540} title={preview ? '确认发送站内信' : '新建站内信'} closable={!pending} keyboard={!pending}
    okText={preview ? '确认发送' : '预览发送'} cancelText={preview ? '返回编辑' : '取消'}
    cancelButtonProps={{ disabled: pending }} confirmLoading={pending}
    onCancel={() => { if (pending) return; if (preview) { setPreview(undefined); setProblem(undefined); } else onClose(); }}
    onOk={() => { if (preview) void send(); else form.submit(); }}>
    <Form form={form} hidden={Boolean(preview)} layout="vertical" requiredMark={false} onFinish={value => {
      setPreview({ ...value, address: value.audience === 'wallet' ? value.address?.trim() : '', requestKey: crypto.randomUUID() });
    }}>
      <TextFields />
      <Form.Item name="audience" label="发送范围" rules={[{ required: true }]}>
        <Select options={audiences} placeholder="选择接收对象" />
      </Form.Item>
      {audience === 'wallet' && <Form.Item name="address" label="钱包地址"
        rules={[{ required: true, pattern: /^0x[0-9a-f]{40}$/i, message: '请输入完整的钱包地址。' }]}>
        <Input maxLength={42} placeholder="0x…" />
      </Form.Item>}
    </Form>
    {preview && <NoticePreview item={preview}><Recipient item={preview} /></NoticePreview>}
    {problem && <Alert type="error" showIcon message={problem} />}
  </Modal>;
}
