import { lazy, Suspense, useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Spin, Typography } from 'antd';
import { ArrowLeft, ArrowRight, KeyRound, ShieldCheck } from 'lucide-react';
import { errorText, finishEnrollment, getAuthMethods, RequestError, startEnrollment, verifyStaffPassword,
  verifyStaffTOTP, type AuthMethods, type StaffEnrollment } from './api';

const callbackErrors = new Set(['staff_login_failed', 'staff_mfa_or_role_required', 'invalid_login', 'staff_auth_unconfigured']);
const callbackURL = new URL(window.location.href);
const callbackError = callbackURL.searchParams.get('loginError');
export const loginProblem = callbackError && callbackErrors.has(callbackError)
  ? new RequestError(403, callbackError).message : undefined;
if (callbackError !== null) {
  callbackURL.searchParams.delete('loginError');
  window.history.replaceState(null, '', callbackURL.pathname + callbackURL.search + callbackURL.hash);
}

export function takeEnrollmentToken() {
  const url = new URL(window.location.href);
  const prefix = '#enroll?';
  if (!url.hash.startsWith(prefix)) return null;
  const token = new URLSearchParams(url.hash.slice(prefix.length)).get('token');
  url.hash = '';
  window.history.replaceState(null, '', url.pathname + url.search);
  return token;
}

export const enrollmentToken = takeEnrollmentToken();

const codeRules = [{ required: true, pattern: /^\d{6}$/, message: '请输入验证器中的 6 位数字。' }];
const QRCode = lazy(() => import('antd/es/qr-code'));

type PasswordFields = { username: string; password: string };
type TOTPFields = { code: string };

function LoginForm({ onLogin, username }: { onLogin: () => void; username?: string }) {
  const [totpForm] = Form.useForm<TOTPFields>();
  const [account, setAccount] = useState(username);
  const [challengeId, setChallengeId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function checkPassword(values: PasswordFields) {
    if (pending) return;
    const accountName = values.username.trim();
    setProblem(undefined);
    setPending(true);
    try {
      const challenge = await verifyStaffPassword({ username: accountName, password: values.password });
      setAccount(accountName);
      setChallengeId(challenge.challengeId);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }

  async function checkCode({ code }: TOTPFields) {
    if (pending || !challengeId) return;
    setProblem(undefined);
    setPending(true);
    try {
      await verifyStaffTOTP(code, challengeId);
      setChallengeId(undefined);
      onLogin();
    } catch (error) {
      if (error instanceof RequestError && error.code === 'login_challenge_expired') {
        setChallengeId(undefined);
      } else {
        totpForm.resetFields(['code']);
      }
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }

  if (!challengeId) return <Form<PasswordFields> key="password" layout="vertical" name="staff-login" className="staff-auth-form"
    initialValues={{ username: account }} requiredMark={false} clearOnDestroy onFinish={values => void checkPassword(values)}>
    <p className="auth-step-copy">首次使用请打开开户邀请，设置密码并绑定验证器。</p>
    <Form.Item name="username" label="登录账号"
      rules={[{ required: true, whitespace: true, message: '请输入登录账号。' }]}>
      <Input autoFocus autoComplete="username" maxLength={128} spellCheck={false} />
    </Form.Item>
    <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码。' }]}>
      <Input.Password autoComplete="current-password" maxLength={128} />
    </Form.Item>
    {problem && <Alert type="error" showIcon message={problem} />}
    <Button type="primary" block size="large" htmlType="submit" loading={pending} disabled={pending}
      icon={<ArrowRight size={16} />} iconPlacement="end">下一步</Button>
  </Form>;

  return <Form<TOTPFields> key="totp" form={totpForm} layout="vertical" name="staff-totp" className="staff-auth-form"
    requiredMark={false} clearOnDestroy onFinish={values => void checkCode(values)}>
    <div className="auth-verify-heading"><ShieldCheck size={18} aria-hidden /> 二次验证</div>
    <p className="auth-step-copy">密码已验证。请在验证器中找到 {account} 的 Sprout Ops 条目，输入当前 6 位验证码。</p>
    <Form.Item name="code" label="动态验证码" rules={codeRules}>
      <Input className="auth-code-input" autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
    </Form.Item>
    {problem && <Alert type="error" showIcon message={problem} />}
    <Button type="primary" block size="large" htmlType="submit" loading={pending} disabled={pending}
      icon={<ArrowRight size={16} />} iconPlacement="end">验证并登录</Button>
    <Button type="text" block disabled={pending} icon={<ArrowLeft size={15} />} onClick={() => {
      setProblem(undefined);
      setChallengeId(undefined);
    }}>返回修改账号或密码</Button>
  </Form>;
}

export function StaffLogin({ onLogin, notice, username }: { onLogin: () => void; notice?: string; username?: string }) {
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ methods?: AuthMethods; problem?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    void getAuthMethods(controller.signal).then(methods => {
      if (!controller.signal.aborted) setResult({ methods });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ problem: errorText(error) });
    });
    return () => controller.abort();
  }, [reload]);

  return <>
    <h1>管理员登录</h1>
    {notice && <Alert type="success" showIcon message={notice} />}
    {loginProblem && !notice && <Alert type="error" showIcon message={loginProblem} />}
    {!result ? <div className="session-progress" role="status"><Spin size="small" /> 正在读取登录方式</div>
      : result.problem ? <Alert type="warning" showIcon message={result.problem} action={
        <Button size="small" onClick={() => { setResult(undefined); setReload(previous => previous + 1); }}>重试</Button>
      } /> : <>
        {result.methods?.local && <LoginForm onLogin={onLogin} username={username} />}
        {result.methods?.oidc && <>
          {!result.methods.local && <p>使用组织账号登录，并在组织的登录页面完成多因素验证。</p>}
          <Button type={result.methods.local ? 'default' : 'primary'} block size="large" href="/admin-api/login"
            icon={<ArrowRight size={16} />} iconPlacement="end">使用组织账号登录</Button>
        </>}
        {!result.methods?.local && !result.methods?.oidc && <Alert type="warning" showIcon
          message="管理员登录尚未配置" description="请由部署人员初始化首位超级管理员。" />}
      </>}
  </>;
}

type EnrollmentFields = { password: string; confirmation: string; code: string };

function EnrollmentForm({ token, details, onComplete }: { token: string; details: StaffEnrollment; onComplete: (username: string) => void }) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function finish({ password, code }: EnrollmentFields) {
    setPending(true);
    setProblem(undefined);
    try {
      await finishEnrollment(token, password, code);
      onComplete(details.username);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setPending(false);
    }
  }

  return <>
    <p>使用验证器应用扫描二维码，然后设置密码并输入动态验证码。</p>
    <div className="staff-auth-enrollment">
      {details.uri && <Suspense fallback={<Spin size="small" />}>
        <QRCode value={details.uri} bgColor="#fff" color="#102218" size={152} aria-label="验证器绑定二维码" />
      </Suspense>}
      <details>
        <summary><KeyRound size={15} aria-hidden /> 手动添加到验证器</summary>
        <dl>
          <div><dt>账号</dt><dd>{details.username}</dd></div>
          <div><dt>类型</dt><dd>基于时间</dd></div>
          <div><dt>密钥</dt><dd><Typography.Text className="identifier" copyable={{ text: details.secret, tooltips: ['复制密钥', '已复制'] }}>{details.secret}</Typography.Text></dd></div>
        </dl>
      </details>
    </div>
    <Form<EnrollmentFields> name="staff-enrollment" layout="vertical" requiredMark={false} className="staff-auth-form" onFinish={values => void finish(values)}>
      <Form.Item name="password" label="设置密码" rules={[
        { required: true, message: '请设置登录密码。' },
        { validator: async (_, value: string | undefined) => {
          if (value && ([...value].length < 12 || new TextEncoder().encode(value).length > 128)) {
            throw new Error('密码需要至少 12 个字符且不超过 128 字节。');
          }
        } },
      ]}>
        <Input.Password autoComplete="new-password" maxLength={128} />
      </Form.Item>
      <Form.Item name="confirmation" label="确认密码" dependencies={['password']} rules={[
        { required: true, message: '请再次输入密码。' },
        ({ getFieldValue }) => ({ validator: async (_, value?: string) => {
          if (value && value !== getFieldValue('password')) throw new Error('两次输入的密码不一致。');
        } }),
      ]}>
        <Input.Password autoComplete="new-password" maxLength={128} />
      </Form.Item>
      <Form.Item name="code" label="动态验证码" rules={codeRules}>
        <Input className="auth-code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
      </Form.Item>
      {problem && <Alert type="error" showIcon message={problem} />}
      <Button type="primary" block size="large" htmlType="submit" loading={pending} disabled={pending}>绑定验证器并启用账号</Button>
    </Form>
  </>;
}

export function StaffEnrollmentView({ token, onComplete, onCancel }: { token: string; onComplete: (username: string) => void; onCancel: () => void }) {
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ details: StaffEnrollment } | { problem: string; retry: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    void startEnrollment(token, controller.signal).then(details => {
      if (!controller.signal.aborted) setResult({ details });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ problem: errorText(error), retry: !(error instanceof RequestError) || error.status >= 429 });
    });
    return () => controller.abort();
  }, [token, reload]);
  return <>
    <h1>启用管理员账号</h1>
    {!result ? <div className="session-progress" role="status"><Spin size="small" /> 正在校验邀请</div>
      : 'details' in result ? <EnrollmentForm token={token} details={result.details} onComplete={onComplete} />
        : <Alert type="error" showIcon message={result.problem} action={result.retry && <Button size="small" onClick={() => {
          setResult(undefined);
          setReload(previous => previous + 1);
        }}>重试</Button>} />}
    <Button type="text" icon={<ArrowLeft size={15} />} onClick={onCancel}>返回登录</Button>
  </>;
}
