import { useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Select, Table, Tag, Typography } from 'antd';
import { ShieldCheck, UserPlus, UserRoundCog } from 'lucide-react';
import { errorText, roleNames, submit, type AssignableRole, type Staff, type StaffInvitation, type StaffRecord } from './api';
import { Identifier, Time, Toolbar, listEmpty, useList } from './lists';

const choices = (['support', 'operator', 'approver'] as const).map(value => ({ value, label: roleNames[value] }));
const roleChoices = [...choices, { value: '', label: '停用后台访问' }];

type InvitationFields = { username: string; name: string; role: AssignableRole };

type StaffDialog = { kind: 'invite' } | { kind: 'role'; account: StaffRecord };

export function StaffPage({ staff }: { staff: Staff }) {
  const list = useList<StaffRecord>('/staff', {});
  const [dialog, setDialog] = useState<StaffDialog>();
  const { message } = App.useApp();
  return <>
    <section className="data-card" aria-label="管理员和角色">
      <Toolbar refresh={list.refresh} loading={list.loading} actions={staff.canInvite !== false &&
        <Button type="primary" icon={<UserPlus size={16} />} onClick={() => setDialog({ kind: 'invite' })}>邀请管理员</Button>}>
        <span className="muted">角色变更后，该管理员需要重新登录。</span>
      </Toolbar>
      {list.error && <Alert type="error" showIcon className="list-error" message={list.error}
        action={<Button size="small" onClick={list.refresh}>重试</Button>} />}
        <Table<StaffRecord> rowKey="subject" dataSource={list.items} size="middle" pagination={false} loading={list.loading}
          scroll={{ x: 730 }} locale={{ emptyText: listEmpty(list, '暂无管理员', UserRoundCog) }} columns={[
            { title: '管理员', key: 'identity', render: (_, account) => <div className="staff-identity">
              {account.name && <strong>{account.name}</strong>}
              <Identifier value={account.subject} />
            </div> },
            { title: '登录方式', key: 'source', width: 125, render: (_, account) => account.source === 'local' ? '账号与验证器' : '组织账号' },
            { title: '角色', key: 'role', width: 135, render: (_, account) => <Tag className={account.role === 'superadmin' ? 'staff-root-tag' : undefined}>
              {account.role ? roleNames[account.role] : '已停用'}
            </Tag> },
            { title: '最近更新', key: 'updatedAt', width: 164, render: (_, account) => <Time value={account.updatedAt} /> },
            { title: '操作', key: 'actions', width: 116, render: (_, account) => account.role === 'superadmin' || account.subject === staff.subject
              ? <span className="staff-protected"><ShieldCheck size={15} aria-hidden /> 受保护</span>
              : <Button type="link" onClick={() => setDialog({ kind: 'role', account })}>修改角色</Button> },
          ]} />
    </section>
    {dialog?.kind === 'invite' && <InviteDialog staff={staff} onClose={() => setDialog(undefined)} onCreated={list.refresh} />}
    {dialog?.kind === 'role' && <RoleDialog staff={staff} account={dialog.account} onClose={() => setDialog(undefined)} onSaved={() => {
      setDialog(undefined);
      list.refresh();
      void message.success('管理员角色已更新');
    }} />}
  </>;
}

function InviteDialog({ staff, onClose, onCreated }: { staff: Staff; onClose: () => void; onCreated: () => void }) {
  const [form] = Form.useForm<InvitationFields>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [invitation, setInvitation] = useState<StaffInvitation>();
  async function create(values: InvitationFields) {
    setPending(true);
    setProblem(undefined);
    try {
      setInvitation(await submit<StaffInvitation>('/staff/invitations', staff.csrfToken, {
        ...values, username: values.username.trim(), name: values.name?.trim() ?? '',
      }));
      onCreated();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }

  const inviteLink = invitation ? window.location.origin + '/#enroll?' + new URLSearchParams({ token: invitation.token }) : '';
  return <Modal open title={invitation ? '邀请已创建' : '邀请管理员'} cancelText="取消"
    okText={invitation ? '完成' : '生成邀请链接'} confirmLoading={pending} closable={!pending}
    keyboard={!pending} onCancel={() => { if (!pending) onClose(); }} onOk={invitation ? onClose : form.submit}
    cancelButtonProps={invitation ? { hidden: true } : { disabled: pending }}>
    {invitation ? <div className="staff-invite-result">
      <p>请通过私密渠道将一次性链接发给受邀人。受邀人打开链接后可设置密码并绑定验证器。</p>
      <Typography.Paragraph className="identifier" copyable={{ text: inviteLink, tooltips: ['复制邀请链接', '已复制'] }}>
        {inviteLink}
      </Typography.Paragraph>
      <p className="muted">到期时间 <Time value={invitation.expiresAt} /></p>
    </div> : <Form form={form} layout="vertical" initialValues={{ role: 'support' }} requiredMark={false} onFinish={values => void create(values)}>
      <Form.Item name="username" label="登录账号" rules={[
        { required: true, whitespace: true, message: '请输入登录账号。' },
        { pattern: /^[a-z0-9][a-z0-9._-]{2,63}$/i, message: '使用 3 至 64 个字母、数字、点、下划线或连字符，以字母或数字开头。' },
      ]}>
        <Input autoFocus maxLength={64} autoComplete="off" spellCheck={false} placeholder="例如 ops-alex" />
      </Form.Item>
      <Form.Item name="name" label="显示名称" rules={[{ validator: async (_, value?: string) => {
        if (value && new TextEncoder().encode(value.trim()).length > 160) throw new Error('显示名称不能超过 160 字节。');
      } }]}>
        <Input maxLength={160} />
      </Form.Item>
      <Form.Item name="role" label="角色" rules={[{ required: true }]}>
        <Select options={choices} />
      </Form.Item>
      {problem && <Alert type="error" showIcon message={problem} />}
    </Form>}
  </Modal>;
}

function RoleDialog({ staff, account, onClose, onSaved }: { staff: Staff; account: StaffRecord; onClose: () => void; onSaved: () => void }) {
  const [role, setRole] = useState<AssignableRole | ''>(account.role === 'superadmin' ? '' : account.role);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  async function save() {
    setPending(true);
    setProblem(undefined);
    try {
      await submit('/staff/role', staff.csrfToken, { subject: account.subject, role });
      onSaved();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }
  return <Modal open title="修改角色" cancelText="取消" okText={role ? '保存角色' : '停用访问'}
    confirmLoading={pending} closable={!pending} keyboard={!pending}
    cancelButtonProps={{ disabled: pending }} okButtonProps={{ disabled: role === account.role, danger: !role }}
    onCancel={() => { if (!pending) onClose(); }} onOk={() => void save()}>
    <div className="staff-role-form">
      <strong>{account.name || account.subject}</strong>
      {account.name && <Identifier value={account.subject} />}
      <Select aria-label="角色" value={role} options={roleChoices} onChange={setRole} disabled={pending} />
      <p className="muted">保存后会结束该管理员的现有会话。</p>
      {problem && <Alert type="error" showIcon message={problem} />}
    </div>
  </Modal>;
}
