import { lazy, StrictMode, Suspense, useEffect, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, Button, ConfigProvider, Result, Spin, Tag, theme, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { ClipboardList, History, LogOut, Mail, Megaphone, Settings2, ShieldCheck, Timer, UserRoundCog, UsersRound } from 'lucide-react';
import { RequestError, errorText, getSession, roleNames, submit, type Mode, type Staff } from './api';
import { enrollmentToken, StaffEnrollmentView, StaffLogin, takeEnrollmentToken } from './staff-auth';
import './style.css';
import { OpsEmptyState } from './empty-state';
import sproutLoader from '../../web/src/sprout-loader.svg?inline';

const UsersPage = lazy(() => import('./lists').then(module => ({ default: module.UsersPage })));
const AuditPage = lazy(() => import('./lists').then(module => ({ default: module.AuditPage })));
const TransfersPage = lazy(() => import('./transfers').then(module => ({ default: module.TransfersPage })));
const StaffPage = lazy(() => import('./staff').then(module => ({ default: module.StaffPage })));
const ConfigurationPage = lazy(() => import('./configuration').then(module => ({ default: module.ConfigurationPage })));
const AnnouncementsPage = lazy(() => import('./notices').then(module => ({ default: module.AnnouncementsPage })));
const InboxPage = lazy(() => import('./notices').then(module => ({ default: module.InboxPage })));
const EventsPage = lazy(() => import('./events'));

const opsTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#42dba8', colorSuccess: '#42dba8', colorInfo: '#80adfa', colorWarning: '#edba6c', colorError: '#f88c97',
    colorBgBase: '#0d1514', colorBgContainer: '#16221f', colorBgElevated: '#1b2925',
    colorText: '#e6f0ed', colorTextSecondary: '#aabbb5', colorTextTertiary: '#91a59e',
    colorBorder: '#334842', colorBorderSecondary: '#283a34',
    colorPrimaryBg: '#172d24', colorPrimaryBorder: '#376d56',
    colorLink: '#7fe1b9', colorLinkHover: '#b4f0d7', colorLinkActive: '#42dba8',
    fontFamily: 'var(--ui-font)', fontFamilyCode: 'var(--mono)', fontSize: 14,
    borderRadius: 8, borderRadiusLG: 12, controlHeight: 36,
  },
  components: {
    Button: { primaryColor: '#04261a', primaryShadow: 'none' },
    Table: { headerBg: '#192922', headerColor: '#aabbb5', rowHoverBg: '#1c2c26', borderColor: '#283a34' },
    Drawer: { colorBgElevated: '#16221f' },
  },
};

const sections = {
  users: { label: '用户', icon: UsersRound, description: '查看已验证钱包的注册时间和最近活动。' },
  transfers: { label: '充提流水', icon: ClipboardList, description: '按钱包和交易哈希跟踪入金及提现的链上进度。' },
  announcements: { label: '公告', icon: Megaphone, description: '编辑并发布交易端公开公告。' },
  inbox: { label: '站内信', icon: Mail, description: '向已验证的钱包发送站内信并查看发送记录。' },
  events: { label: '事件合约', icon: Timer, description: '管理模拟合约规则、赔付储备和结算记录。' },
  config: { label: '运营配置', icon: Settings2, description: '管理充值开关、服务费率和交易页提示的生效版本。' },
  audit: { label: '审计', icon: History, description: '查询运营操作、配置变更和经手管理员。' },
  staff: { label: '管理员', icon: UserRoundCog, description: '邀请管理员，分配角色和停用后台访问。' },
} as const;
type Section = keyof typeof sections;

function readLocation(): { section: Section; query: string; mode: Mode | '' } {
  const [path = '', query] = location.hash.slice(1).split('?');
  const section = Object.hasOwn(sections, path) ? path as Section : 'users';
  const filters = new URLSearchParams(query);
  const mode = filters.get('mode');
  return { section, query: filters.get('q') ?? '', mode: mode === 'mainnet' || mode === 'testnet' ? mode : '' };
}

function Brand() {
  return <div className="brand">
    <img src="/sprout-mark.svg" width={36} height={36} alt="" />
    <span>Sprout 运营后台</span>
  </div>;
}

function SproutIndicator({ size, className, style }: { size: number; className?: string; style?: CSSProperties }) {
  return <picture className={className} style={{ ...style, display: 'block', width: size, height: size }}>
    <source media="(prefers-reduced-motion: reduce)" srcSet="/sprout-mark.svg" />
    <img src={sproutLoader} alt="" width={size} height={size} style={{ display: 'block' }} />
  </picture>;
}

type Access = { state: 'loading' | 'locked' | 'error'; message?: string } | { state: 'ready'; staff: Staff };

function Admin() {
  const [access, setAccess] = useState<Access>({ state: 'loading' });
  const [authRevision, setAuthRevision] = useState(0);
  const [route, setRoute] = useState(readLocation);
  const [enrollment, setEnrollment] = useState(enrollmentToken);
  const [enrolledUser, setEnrolledUser] = useState<string>();
  const [exiting, setExiting] = useState(false);
  const { message } = AntApp.useApp();

  useEffect(() => {
    const sync = () => {
      const token = takeEnrollmentToken();
      if (token) setEnrollment(token);
      setRoute(readLocation());
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    const expire = () => setAccess({ state: 'locked' });
    window.addEventListener('sprout-ops-session-expired', expire);
    return () => window.removeEventListener('sprout-ops-session-expired', expire);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getSession(controller.signal).then(staff => {
      if (!controller.signal.aborted) {
        setAccess({ state: 'ready', staff });
        setEnrolledUser(undefined);
      }
    }).catch(error => {
      if (controller.signal.aborted) return;
      setAccess(error instanceof RequestError && (error.status === 401 || error.code === 'staff_role_required')
        ? { state: 'locked' } : { state: 'error', message: errorText(error) });
    });
    return () => controller.abort();
  }, [authRevision]);

  async function logout(staff: Staff) {
    if (exiting) return;
    setExiting(true);
    try {
      await submit('/logout', staff.csrfToken);
      setAccess({ state: 'locked' });
    } catch (error) {
      void message.error(errorText(error));
    } finally {
      setExiting(false);
    }
  }

  function refreshSession() {
    setAccess({ state: 'loading' });
    setAuthRevision(previous => previous + 1);
  }

  if (enrollment) {
    return <main className="session-shell"><div className="session-card">
      <Brand />
      <StaffEnrollmentView key={enrollment} token={enrollment} onCancel={() => setEnrollment(null)} onComplete={username => {
        setEnrollment(null);
        setEnrolledUser(username);
        refreshSession();
      }} />
    </div></main>;
  }

  if (access.state !== 'ready') {
    return <main className="session-shell">
      <div className="session-card">
        <Brand />
        {access.state === 'loading' ? <div className="session-progress" role="status"><Spin size="small" /> 正在验证会话</div>
          : access.state === 'locked' ? <StaffLogin onLogin={refreshSession} username={enrolledUser}
            notice={enrolledUser ? '验证器已绑定。请使用账号和下一组动态验证码登录。' : undefined} />
            : <Result status="warning" title="暂时无法验证会话" subTitle={access.message} extra={
              <Button type="primary" onClick={refreshSession}>重试</Button>
            } />}
      </div>
    </main>;
  }

  const { staff } = access;
  const visibleSections = (Object.keys(sections) as Section[]).filter(section => {
    if (section === 'staff') return staff.role === 'superadmin';
    if (section === 'events') return staff.eventsSimulation === true;
    if (section === 'announcements' || section === 'inbox') return staff.role === 'operator' || staff.role === 'superadmin';
    return true;
  });
  const section = visibleSections.includes(route.section) ? route.section : 'users';
  const current = sections[section];
  return <div className="ops-layout">
    <aside className="sidebar">
      <Brand />
      <nav aria-label="运营后台">
        {visibleSections.map(item => {
          const { icon: Icon, label } = sections[item];
          return <a key={item} href={'#' + item} aria-current={section === item ? 'page' : undefined}>
            <Icon size={17} aria-hidden /> <span>{label}</span>
          </a>;
        })}
      </nav>
    </aside>
    <div className="ops-workspace">
      <header className="workspace-header">
        <span className="workspace-brand">Sprout</span>
        <div className="workspace-staff">
          <ShieldCheck size={16} className="staff-shield" aria-hidden />
          <span className="staff-name" title={staff.name || staff.subject}>{staff.name || staff.subject}</span>
          <Tag>{roleNames[staff.role] ?? '管理员'}</Tag>
          <Button size="small" type="text" icon={<LogOut size={15} />} loading={exiting} onClick={() => void logout(staff)}>退出</Button>
        </div>
      </header>
      <main className="main">
        <div className="page-heading">
          <h1>{current.label}</h1>
          <p>{current.description}</p>
        </div>
        <Suspense fallback={<div className="session-progress" role="status"><Spin size="small" /> 正在加载</div>}>
          {section === 'users' && <UsersPage onOpenWallet={user => { location.hash = 'transfers?' + new URLSearchParams({ q: user.address, mode: user.mode }); }} />}
          {section === 'transfers' && <TransfersPage key={route.mode + '/' + route.query} staff={staff} initialQuery={route.query} initialMode={route.mode} />}
          {section === 'config' && <ConfigurationPage staff={staff} />}
          {section === 'announcements' && <AnnouncementsPage staff={staff} />}
          {section === 'inbox' && <InboxPage staff={staff} />}
          {section === 'events' && <EventsPage staff={staff} />}
          {section === 'audit' && <AuditPage />}
          {section === 'staff' && <StaffPage staff={staff} />}
        </Suspense>
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider locale={zhCN} theme={opsTheme}
      spin={{ indicator: <SproutIndicator size={34} /> }}
      button={{ autoInsertSpace: false, loadingIcon: <SproutIndicator size={20} /> }}
      renderEmpty={component => <OpsEmptyState title={component === 'Table' ? '暂无记录' : '暂无可选内容'}
        compact={component !== 'Table'} />}>
      <AntApp><Admin /></AntApp>
    </ConfigProvider>
  </StrictMode>,
);
