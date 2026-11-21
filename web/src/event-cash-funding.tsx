import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Segmented } from 'antd';
import { createWalletClient, custom, isAddress } from 'viem';
import { HttpTransport } from '@nktkas/hyperliquid';
import { sendAsset } from '@nktkas/hyperliquid/api/exchange';
import { eventErrorText, eventRequest, EventRequestError, type EventAction, type EventPage } from './event-contracts-api';
import { walletNeedsVerification } from './event-wallet-session';
import { checkFundingWallet, FundingError, fundingRoutes, switchFundingChain, type FundingProvider } from './funding';
import { pollWhenVisible } from './market';
import type { Address, LiveMode } from './types';

type CashDirection = 'deposit' | 'withdrawal';
type CashAction = {
  type: 'sendAsset'; hyperliquidChain: 'Mainnet' | 'Testnet'; token: string; amount: string; destination: Address;
  sourceDex: 'spot'; destinationDex: 'spot'; fromSubAccount: ''; nonce: number;
};
type CashRecord = {
  id: string; kind: CashDirection; amount: string; state: 'pending' | 'prepared' | 'approved' | 'confirmed' | 'rejected';
  wallet: Address; hash?: string; action?: CashAction; createdAt: string;
};
const stateText = {
  pending: '待处理', prepared: '等待复核', approved: '等待 HyperCore 确认', confirmed: '已确认', rejected: '已退回',
};
const amountPattern = /^[0-9]{1,7}(\.[0-9]{1,6})?$/;
const namespace = 'real-events';
const depositSigningWindow = 15 * 60_000;
const expiredDeposit = '充值签名时间已结束。请先核对这笔请求的到账记录，再发起新的充值。';

function restoreSubmission(key: string): EventAction | undefined {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? 'null') as EventAction | null;
    if (item && (item.path === '/cash/deposit' || item.path === '/cash/withdrawal') && typeof item.key === 'string') return item;
  } catch { /* Storage is optional. */ }
}

export function EventCashFunding({ owner, mode, getProvider, ready, onChange, onVerify }: {
  owner: Address; mode: LiveMode; getProvider: FundingProvider; ready: boolean; onChange: () => void; onVerify: () => void;
}) {
  const storageKey = 'sprout:event-cash:' + mode + ':' + owner.toLowerCase();
  const [direction, setDirection] = useState<CashDirection>('deposit');
  const [amount, setAmount] = useState('');
  const [items, setItems] = useState<CashRecord[]>([]);
  const [cursor, setCursor] = useState('');
  const [next, setNext] = useState('');
  const [reload, setReload] = useState(0);
  const [submission, setSubmission] = useState(() => restoreSubmission(storageKey));
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const custodyReady = useRef(ready);
  custodyReady.current = ready;
  const lifecycle = useRef(false);
  useEffect(() => {
    lifecycle.current = true;
    return () => { lifecycle.current = false; };
  }, []);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [selected, setSelected] = useState<CashRecord>();

  useEffect(() => pollWhenVisible(async signal => {
    try {
      const page = await eventRequest<EventPage<CashRecord>>('/cash?' + new URLSearchParams(cursor ? { cursor } : {}),
        { namespace, owner, signal });
      if (!signal.aborted) {
        setItems(page.items);
        setNext(page.nextCursor ?? '');
        setHistoryError('');
      }
    } catch (error) {
      if (!signal.aborted) setHistoryError(eventErrorText(error));
    }
    return 4000;
  }), [owner, cursor, reload]);

  function remember(action?: EventAction) {
    setSubmission(action);
    try {
      if (action) sessionStorage.setItem(storageKey, JSON.stringify(action));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The current dialog retains the request. */ }
  }

  async function requestCash() {
    if (lock.current) return;
    const action = submission ?? {
      path: direction === 'deposit' ? '/cash/deposit' : '/cash/withdrawal', key: crypto.randomUUID(), body: { amount },
    };
    lock.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    remember(action);
    try {
      const item = await eventRequest<CashRecord>(action.path, { namespace, owner, action });
      remember();
      setAmount('');
      setSelected(item.kind === 'deposit' && item.action ? item : undefined);
      setCursor('');
      setReload(value => value + 1);
      if (item.kind === 'withdrawal') {
        setMessage(item.state === 'confirmed' ? '提现已到账。' : item.state === 'rejected' ? '提现已退回，金额已返还平台资金账户。'
          : '提现已提交。金额已冻结，复核后将转回当前钱包的 HyperCore 现货账户。');
      } else if (item.state === 'confirmed') {
        setMessage('这笔充值已到账。');
      } else if (!item.action) {
        setError(expiredDeposit);
      }
      onChange();
    } catch (error) {
      const auth = walletNeedsVerification(error);
      if (auth) onVerify();
      if (error instanceof EventRequestError && error.status < 500 && !auth) remember();
      setError(eventErrorText(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function signDeposit(record: CashRecord) {
    const action = record.action;
    if (!action || lock.current || !ready || record.wallet.toLowerCase() !== owner.toLowerCase() ||
        action.hyperliquidChain !== (mode === 'mainnet' ? 'Mainnet' : 'Testnet') ||
        action.type !== 'sendAsset' || action.sourceDex !== 'spot' || action.destinationDex !== 'spot' ||
        action.fromSubAccount !== '' || action.amount !== record.amount || !isAddress(action.destination) ||
        !/^USDC:0x[0-9a-f]{32}$/.test(action.token) || !Number.isSafeInteger(action.nonce) || action.nonce <= 0) return;
    const expiresAt = Date.parse(record.createdAt) + depositSigningWindow;
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      setSelected(undefined);
      setError(expiredDeposit);
      return;
    }
    lock.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    let submitted = false;
    try {
      await switchFundingChain(getProvider, owner, mode);
      const provider = await checkFundingWallet(getProvider, owner, mode);
      const wallet = createWalletClient({ account: owner, chain: fundingRoutes[mode].chain, transport: custom(provider, { retryCount: 0 }) });
      const api = new HttpTransport({ isTestnet: mode === 'testnet', timeout: 8000, fetchOptions: { redirect: 'error' } });
      await sendAsset({
        wallet, nonceManager: () => action.nonce,
        transport: {
          isTestnet: api.isTestnet,
          async request<T>(endpoint: 'info' | 'exchange', payload: unknown, signal?: AbortSignal) {
            await checkFundingWallet(getProvider, owner, mode, provider);
            if (Date.now() >= expiresAt) throw new FundingError(expiredDeposit);
            if (!lifecycle.current || !custodyReady.current) throw new FundingError('资金状态已更新，请重新查看这笔充值请求。');
            submitted = true;
            return api.request<T>(endpoint, payload, signal);
          },
        },
      }, { destination: action.destination, token: action.token, amount: action.amount,
        sourceDex: action.sourceDex, destinationDex: action.destinationDex, fromSubAccount: action.fromSubAccount });
      setSelected(undefined);
      setMessage('转账已提交，等待 HyperCore 到账确认。到账后可从平台资金划转到事件账户。');
    } catch (error) {
      if (Date.now() >= expiresAt) setSelected(undefined);
      setError(submitted ? '尚未确认转账结果。请先核对下方记录。'
        : Date.now() >= expiresAt ? expiredDeposit
          : error instanceof FundingError ? error.message : '签名未完成。可以返回这笔请求重新签名。');
    } finally {
      setReload(value => value + 1);
      lock.current = false;
      setBusy(false);
    }
  }

  const signable = selected && items.find(item => item.id === selected.id)?.state === 'confirmed' ? undefined : selected;
  return <section className="events-cash-funding" aria-label="HyperCore 充值与提现">
    <Segmented<CashDirection> block aria-label="充值与提现" value={direction} disabled={busy || Boolean(submission)}
      onChange={value => { setDirection(value); setSelected(undefined); setMessage(''); setError(''); }}
      options={[{ value: 'deposit', label: 'HyperCore 充值' }, { value: 'withdrawal', label: '原路提现' }]} />
    {message && <Alert showIcon type="info" title={message} />}
    {error && <Alert showIcon type="warning" title={error} />}
    {signable?.action ? <div className="events-cash-instruction">
      <span>从 HyperCore 现货转入 {signable.amount} USDC</span>
      <code>{signable.action.destination}</code>
      <Button type="primary" loading={busy} disabled={!ready} onClick={() => void signDeposit(signable)}>签名并转账</Button>
      <Button type="text" disabled={busy} onClick={() => setSelected(undefined)}>返回</Button>
    </div> : <div className="events-cash-instruction">
      <small>{direction === 'deposit' ? '从当前钱包的 HyperCore 现货余额充值。'
        : '先把事件资金划回平台资金。提现只转回当前钱包的 HyperCore 现货账户。'}</small>
      <Input inputMode="decimal" suffix="USDC" aria-label="充提金额" placeholder="输入金额" value={amount}
        disabled={busy || Boolean(submission)} onChange={event => setAmount(event.target.value)} />
      <Button loading={busy} disabled={!submission && (!amountPattern.test(amount) || Number(amount) <= 0 ||
        (direction === 'deposit' && !ready))} onClick={() => void requestCash()}>
        {submission ? '重试同一笔请求' : direction === 'deposit' ? '生成充值请求' : '申请提现'}
      </Button>
    </div>}
    <details>
      <summary>充提记录</summary>
      {historyError && <Alert type="warning" title={historyError} />}
      {!historyError && !items.length && <p>暂无充提记录</p>}
      <ul className="events-cash-records">
        {items.map(item => <li key={item.id}>
          <span>{item.kind === 'deposit' ? '充值' : '提现'} · {item.amount} USDC</span>
          <span>{item.kind === 'deposit' && item.state === 'pending'
            ? item.action ? '待签名或到账' : '待核对' : stateText[item.state]}</span>
          {item.action && <Button type="link" size="small" disabled={busy} onClick={() => setSelected(item)}>查看请求</Button>}
          {item.hash && <code title={item.hash}>{item.hash.slice(0, 14)}…{item.hash.slice(-6)}</code>}
        </li>)}
      </ul>
      <div className="events-cash-record-pages">
        {cursor && <Button size="small" onClick={() => setCursor('')}>最新</Button>}
        {next && <Button size="small" onClick={() => setCursor(next)}>更早记录</Button>}
      </div>
    </details>
  </section>;
}
