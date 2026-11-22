export type Mode = 'mainnet' | 'testnet';
export type AssignableRole = 'support' | 'operator' | 'approver';
export type StaffRole = AssignableRole | 'superadmin';

export const roleNames: Record<StaffRole, string> = {
  support: '客服', operator: '运营', approver: '审批员', superadmin: '超级管理员',
};

export type StaffRecord = {
  subject: string;
  name?: string;
  role: StaffRole | '';
  source: 'local' | 'oidc';
  updatedAt?: string;
};

export type AuthMethods = { local: boolean; oidc: boolean };
export type StaffEnrollment = { username: string; secret: string; uri: string };
export type StaffInvitation = { token: string; expiresAt: string };

export type Staff = {
  subject: string;
  name: string;
  role: StaffRole;
  csrfToken: string;
  canInvite?: boolean;
  eventsSimulation?: boolean;
  eventsCashNetwork?: Mode;
};

export type WalletUser = {
  id: string;
  address: string;
  mode: Mode;
  createdAt: string;
  lastSeenAt: string;
};

export type TransferStatus = 'submitted' | 'source_confirmed' | 'bridging' | 'credited' | 'needs_review' | 'failed';
export type TransferDirection = 'deposit' | 'withdrawal';

export type TransferNote = {
  text: string;
  subject: string;
  createdAt: string;
};

export type Transfer = {
  id: string;
  address: string;
  mode: Mode;
  direction: TransferDirection;
  status: TransferStatus;
  sourceTxHash?: string;
  destinationTxHash?: string;
  coreNonce?: string;
  amount?: string;
  receivedAmount?: string;
  createdAt: string;
  updatedAt: string;
  notes?: TransferNote[];
  evidence?: {
    sourceHash?: string;
    sourceBlockHash?: string;
    destinationBlockHash?: string;
    forwardTxHash?: string;
    messageNonce?: string;
    coreLedgerHash?: string;
    sourceLogIndex?: number;
    nextBlock?: number;
    reason?: string;
  };
};

export type FundingStats = {
  queued: number;
  needsReview: number;
  oldestPendingAt: string | null;
};

export type EventOrderTotals = {
  orders: number;
  open: number;
  wins: number;
  losses: number;
  ties: number;
  voids: number;
  staked: string;
  net: string;
};
export type EventOrderSummary = EventOrderTotals & { wallets: number; from?: string; through?: string };
export type EventOrderWallet = EventOrderTotals & { address: string };
export type EventRiskPolicy = {
  revision: number;
  enabled: boolean;
  winLimit: number;
  profitLimit: string;
  orderLimit: number;
  stakeLimit: string;
  windowSeconds: number;
  restrictedAmount: string;
  restrictedOpen: number;
  restrictionSeconds: number;
  repeatAction: 'pause' | 'limit';
  symbol: string;
  seconds: number;
  startedAt: string;
};
export type EventRiskFlag = {
  id: string;
  address: string;
  winStreak: number;
  netProfit: string;
  winTriggered: boolean;
  netTriggered: boolean;
  flaggedAt: string;
  releasedAt?: string;
  expiresAt?: string;
  source: 'auto' | 'manual';
  stage: 'paused' | 'limited';
  maxAmount: string;
  maxOpen: number;
  triggerKind: 'settlement' | 'submission' | 'manual';
  detail: string;
  policyRevision?: number;
  requestMetrics?: { orderCount: number; orderLimit: number; stake: string; stakeLimit: string };
};
export type EventRiskNamespace = 'events' | 'real-events';
export type EventExposureLimit = {
  id?: number; symbol: string; seconds: number; direction: '' | 'up' | 'down'; bucketSeconds: number; maxProfit: string;
};
export type EventExposureHit = {
  id: string; ruleId: number; address: string; symbol: string; seconds: number; direction: 'up' | 'down'; amount: string; decidedAt: string;
};
export type EventWalletRestriction = {
  address: string; action: 'limit' | 'pause'; maxAmount: string; maxOpen: number; forSeconds: number; reason: string;
};
export type EventPlatformPnL = {
  net: string;
  settledOrders: number;
  days: { date: string; net: string; cumulative: string }[];
};

export type ConfigDraft = {
  mode: Mode;
  baseRevision?: number;
  depositEnabled: boolean;
  feeRateTenthsBps: number | null;
  announcement: string;
};

export type ConfigRevision = ConfigDraft & {
  id: string;
  revision: number;
  baseRevision: number;
  status: 'draft' | 'published' | 'superseded';
  createdBy: string;
  createdByName?: string;
  approvedBy?: string;
  approvedByName?: string;
  createdAt: string;
  publishedAt?: string;
};

export type AuditEntry = {
  id: string;
  subject: string;
  subjectName?: string;
  action: string;
  resource: string;
  mode?: Mode;
  createdAt: string;
};

export type Page<T> = { items: T[]; nextCursor?: string };
export type Filter = Record<string, string>;

const errorMessages: Record<string, string> = {
  notice_permission_required: '仅运营和超级管理员可以管理公告与站内信。',
  invalid_notice: '请检查标题、正文、网络和发送范围。',
  stale_announcement: '公告已有更新，请刷新后再操作。',
  notice_wallet_unverified: '此钱包在所选网络还未验证，无法接收站内信。',
  notice_request_conflict: '此请求已经用于发送其他内容，请重新确认。',
  forbidden: '当前账号没有执行该操作的权限。',
  staff_auth_unconfigured: '管理员登录尚未配置。请由部署人员初始化首位超级管理员。',
  staff_role_required: '此账号没有可用的后台角色，请联系超级管理员。',
  staff_login_failed: '组织账号登录失败，请重新发起登录。',
  staff_mfa_or_role_required: '请在组织账户完成多因素验证，并确认已获得Sprout 后台角色。',
  invalid_login: '登录请求已失效，请重新发起登录。',
  invalid_credentials: '账号或密码有误，请重试。',
  login_challenge_expired: '登录验证已过期，请重新输入账号和密码。',
  code_already_used: '该验证码已使用，请等待验证器刷新后再试。',
  too_many_attempts: '验证尝试过多，请稍后重试。',
  invalid_invitation: '开户邀请已使用、已过期或已被替换。请打开最新的邀请链接。',
  invalid_role: '请选择有效的管理员角色。',
  invalid_staff_role: '请选择有效的管理员角色。',
  superadmin_required: '只有超级管理员可以管理后台角色。',
  staff_not_found: '该管理员已不存在，请刷新列表。',
  staff_role_unchanged: '该管理员的角色已更新，请刷新列表。',
  invalid_username: '登录账号格式不正确，请检查输入。',
  username_taken: '该登录账号已存在或已有待接受的邀请。',
  staff_role_protected: '该超级管理员的角色受保护。',
  invalid_password: '请使用至少 12 个字符且不超过 128 字节的密码。',
  invalid_code: '动态验证码无效，请输入验证器中的最新 6 位数字。',
  unauthenticated: '会话已过期，请重新登录。',
  csrf_check_failed: '会话校验失败，请刷新页面后重试。',
  invalid_payload: '请检查输入后重试。',
  invalid_filter: '筛选条件不正确，请检查搜索内容。',
  invalid_config: '配置内容不正确，请检查费率与公告。',
  invalid_note: '请填写有效的客服备注。',
  not_found: '该记录已不存在，请刷新列表。',
  conflict: '记录状态已更新，请刷新后重试。',
  stale_config_revision: '配置版本已更新，请查看最新版本后重新提交。',
  config_not_published: '当前没有可暂停的已发布配置。',
  config_not_a_draft: '该配置已更新，请刷新配置列表。',
  separate_approver_required: '请由另一位审批人发布此版本。',
  event_rules_changed: '事件合约配置已更新，请读取最新版本后再发布。',
  invalid_event_rules: '请检查事件合约的期限、赔付率和金额范围。',
  event_rules_permission_required: '当前账号没有发布事件合约规则的权限。',
  invalid_event_risk_policy: '请检查触发阈值、统计窗口和限额。启用时至少设置一个触发阈值。',
  event_risk_policy_changed: '风控规则已更新，请刷新后重试。',
  invalid_event_wallet_restriction: '请核对钱包地址、额度、时长和原因。',
  event_risk_wallet_unknown: '该钱包尚未在此资金环境完成验证。',
  invalid_event_exposure_limit: '请核对标的、时间和最大净赔付。',
  event_extended_risk_unavailable: '当前运营服务缺少此风控接口，请更新服务后刷新。',
  event_exposure_limit_missing: '这条敞口规则已被移除。',
  event_risk_permission_required: '当前账号没有修改风控规则或解除暂停的权限。',
  event_cash_reconciliation_paused: '对账尚未通过，暂不可复核出款。',
  event_cash_state_changed: '这笔提现的状态已变化，请刷新后重试。',
  event_cash_independent_approval_required: '需要由另一位管理员复核。',
  event_cash_permission_required: '当前账号没有此提现操作权限。',
  event_risk_already_released: '此限制已结束，请刷新列表。',
};

export class RequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super((code ? errorMessages[code] : undefined) ?? (status === 401 ? errorMessages.unauthenticated
      : status === 403 ? errorMessages.forbidden : status === 409 ? errorMessages.conflict
        : '暂时无法完成请求，请重试。'));
  }
}

async function request<T>(path: string, options: RequestInit = {}, checkSession = true): Promise<T> {
  const response = await fetch('/admin-api' + path, { credentials: 'same-origin', cache: 'no-store', ...options });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: string };
    if (response.status === 401 && checkSession) window.dispatchEvent(new Event('sprout-ops-session-expired'));
    const extendedRisk = /^\/(?:real-)?events\/risk\/(?:wallets|exposure)(?:[/?]|$)/.test(path);
    const code = error.error ?? (response.status === 404 && extendedRisk ? 'event_extended_risk_unavailable' : undefined);
    throw new RequestError(response.status, code);
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function getSession(signal: AbortSignal) {
  return request<Staff>('/session', { signal }, false);
}

export function getAuthMethods(signal: AbortSignal) {
  return request<AuthMethods>('/auth-methods', { signal }, false);
}

export function verifyStaffPassword(values: { username: string; password: string }) {
  return postAuth<{ challengeId: string }>('/login/password', values);
}

export function verifyStaffTOTP(code: string, challengeId: string) {
  return postAuth<void>('/login/totp', { code, challengeId });
}

export function startEnrollment(token: string, signal: AbortSignal) {
  return postAuth<StaffEnrollment>('/enroll/start', { token }, signal);
}

export function finishEnrollment(token: string, password: string, code: string) {
  return postAuth<void>('/enroll/finish', { token, password, code });
}

function postAuth<T>(path: string, body: object, signal?: AbortSignal) {
  return request<T>(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }, false);
}

export function readPage<T>(path: string, filter: Filter, cursor: string, signal: AbortSignal) {
  const params = new URLSearchParams({ limit: '25' });
  for (const [name, value] of Object.entries(filter)) if (value !== '') params.set(name, value);
  if (cursor) params.set('cursor', cursor);
  return request<Page<T>>(path + '?' + params, { signal });
}

export function readTransfer(id: string, signal: AbortSignal) {
  return request<Transfer>('/transfers/' + encodeURIComponent(id), { signal });
}

export function readFundingStats(mode: Mode | '', signal: AbortSignal) {
  const query = mode ? '?' + new URLSearchParams({ mode }) : '';
  return request<FundingStats>('/funding-stats' + query, { signal });
}

export function readEventState<T>(signal: AbortSignal, namespace: 'events' | 'real-events' = 'events') {
  return request<T>('/' + namespace + '/state', { signal });
}

export function readEventCashHealth<T>(signal: AbortSignal) {
  return request<T>('/real-events/cash/health', { signal });
}

export function readEventOrderSummary(filters: Filter, signal: AbortSignal) {
  return request<EventOrderSummary>('/events/orders/summary?' + new URLSearchParams(filters), { signal });
}

export function readEventPlatformPnL(signal: AbortSignal) {
  return request<EventPlatformPnL>('/events/orders/platform-pnl', { signal });
}

const extendedRiskDefaults = {
  orderLimit: 0,
  stakeLimit: '0',
  windowSeconds: 900,
  restrictedAmount: '2',
  restrictedOpen: 1,
  restrictionSeconds: 1800,
  repeatAction: 'pause',
  symbol: '',
  seconds: 0,
} satisfies Partial<EventRiskPolicy>;

type ExtendedRiskKeys = keyof typeof extendedRiskDefaults;
type RiskPolicyResponse = Omit<EventRiskPolicy, ExtendedRiskKeys> & Partial<Pick<EventRiskPolicy, ExtendedRiskKeys>>;
export type RiskPolicySnapshot = { policy: EventRiskPolicy; supportsExtendedRisk: boolean };

function riskPolicySnapshot(value: RiskPolicyResponse): RiskPolicySnapshot {
  const supportsExtendedRisk = value.orderLimit != null && value.stakeLimit != null && value.windowSeconds != null
    && value.restrictedAmount != null && value.restrictedOpen != null && value.restrictionSeconds != null
    && value.repeatAction != null && value.symbol != null && value.seconds != null;
  const { revision, enabled, winLimit, profitLimit, startedAt } = value;
  return {
    supportsExtendedRisk,
    policy: {
      revision, enabled, winLimit, profitLimit, startedAt,
      orderLimit: value.orderLimit ?? extendedRiskDefaults.orderLimit,
      stakeLimit: value.stakeLimit ?? extendedRiskDefaults.stakeLimit,
      windowSeconds: value.windowSeconds ?? extendedRiskDefaults.windowSeconds,
      restrictedAmount: value.restrictedAmount ?? extendedRiskDefaults.restrictedAmount,
      restrictedOpen: value.restrictedOpen ?? extendedRiskDefaults.restrictedOpen,
      restrictionSeconds: value.restrictionSeconds ?? extendedRiskDefaults.restrictionSeconds,
      repeatAction: value.repeatAction ?? extendedRiskDefaults.repeatAction,
      symbol: value.symbol ?? extendedRiskDefaults.symbol,
      seconds: value.seconds ?? extendedRiskDefaults.seconds,
    },
  };
}

export async function readEventRiskPolicy(signal: AbortSignal, namespace: EventRiskNamespace) {
  const result = await request<RiskPolicyResponse>('/' + namespace + '/risk/settings', { signal });
  return riskPolicySnapshot(result);
}

export async function saveEventRiskPolicy(namespace: EventRiskNamespace, csrfToken: string, snapshot: RiskPolicySnapshot) {
  const { revision: baseRevision, startedAt: _startedAt, ...limits } = snapshot.policy;
  const { enabled, winLimit, profitLimit } = limits;
  const body = snapshot.supportsExtendedRisk ? { baseRevision, ...limits } : { baseRevision, enabled, winLimit, profitLimit };
  const result = await submit<RiskPolicyResponse>('/' + namespace + '/risk/settings', csrfToken, body);
  return riskPolicySnapshot(result);
}

export function readEventExposureLimits(signal: AbortSignal, namespace: EventRiskNamespace) {
  return request<EventExposureLimit[]>('/' + namespace + '/risk/exposure', { signal });
}

export function submit<T = void>(path: string, csrfToken: string, body?: unknown, method: 'POST' | 'PATCH' = 'POST') {
  return request<T>(path, {
    method,
    headers: {
      'X-CSRF-Token': csrfToken,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function errorText(error: unknown) {
  return error instanceof RequestError ? error.message : '暂时无法连接运营服务，请重试。';
}
