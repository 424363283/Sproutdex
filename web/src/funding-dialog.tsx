import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Modal, Tag, Tooltip } from 'antd';
import { ArrowDownToLine, ArrowUpFromLine, Check, CircleDollarSign, Copy, FileClock, RefreshCw, Wallet } from 'lucide-react';
import { EmptyState } from './empty-state';
import {
  FundingError, formatFundingLink, fundingHash, fundingRoutes, fundingWalletChain, getFundingQuote, parseUSDC, readFundingBalance, readWithdrawableBalance,
  submitFundingDeposit, submitFundingWithdrawal, switchFundingChain, walletDeclined,
  type DepositAttempt, type FundingAvailability, type FundingProvider, type FundingQuote, type FundingView,
} from './funding';
import {
  enableFundingTracking, markWithdrawalAccepted, readLocalTransfers, recordDepositAttempt, recordFundingTransfer,
  recoverLocalDeposits, removeLocalTransfer, syncFundingRecords, transferKey, watchLocalTransfers, withFundingLock,
  type ObservedTransfer, type TransferIdentity, type TransferStatus,
} from './funding-tracking';
import { pollWhenVisible } from './market';
import type { Address, LiveMode } from './types';
import './funding-dialog.css';

type Props = {
  mode: LiveMode;
  owner: Address;
  view: FundingView;
  availability?: FundingAvailability;
  getProvider: FundingProvider;
  onClose: () => void;
  onHistory: () => void;
  onRefreshAvailability: () => void;
  onBalanceChange: () => void;
};

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const stageText: Record<TransferStatus, string> = {
  submitted: '已提交', source_confirmed: '源链已确认', bridging: '跨链处理中', credited: '已到账', needs_review: '待核查', failed: '未成功',
};
const stageColor: Partial<Record<TransferStatus, string>> = {
  credited: 'success', needs_review: 'warning', failed: 'error', bridging: 'processing',
};
const money = (amount: string) => amount + ' USDC';

function FundingDestination({ owner, deposit, network, testnet }: {
  owner: Address; deposit: boolean; network: string; testnet: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [showAddress, setShowAddress] = useState(false);

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(owner);
      setCopied(true);
    } catch {
      setShowAddress(true);
    }
  }

  return <dl className="funding-destination">
    <div>
      <dt>资产</dt>
      <dd><span className="funding-token">原生 USDC</span></dd>
    </div>
    <div>
      <dt>{deposit ? '充值网络' : '到账网络'}</dt>
      <dd>{network}{testnet && <span className="funding-testnet">测试网</span>}</dd>
    </div>
    <div className="funding-destination-account">
      <dt>{deposit ? '到账账户' : '收款钱包'}</dt>
      <dd>
        <Tooltip title={owner}>
          <code aria-label={owner} tabIndex={0}>{showAddress ? owner : owner.slice(0, 8) + '…' + owner.slice(-6)}</code>
        </Tooltip>
        <Button type="text" className="funding-copy" aria-label={copied ? '钱包地址已复制' : '复制钱包地址'}
          icon={copied ? <Check size={15} /> : <Copy size={15} />} onClick={() => void copyAddress()} />
      </dd>
    </div>
  </dl>;
}

function disabledFundingDescription(deposit: boolean, availability?: FundingAvailability) {
  if (!availability) return '请刷新配置后再试。';
  if (!deposit) return '该网络的站内提现服务当前未启用。';
  switch (availability.depositStatus) {
    case 'awaiting_publication': return '运营配置发布后即可使用站内充值。';
    case 'paused': return '该网络的站内充值已暂停，已提交的交易可在充提进度中查看。';
    default: return '该网络的站内充值服务暂不可用，请稍后刷新配置。';
  }
}

function displayError(error: unknown, fallback: string) {
  if (error instanceof FundingError) return error.message;
  return walletDeclined(error) ? '钱包操作已取消。' : fallback;
}

function FundingHistory({ mode, owner, getProvider, focus, onHistory, onBalanceChange }:
  Pick<Props, 'mode' | 'owner' | 'getProvider' | 'onHistory' | 'onBalanceChange'> & { focus?: TransferIdentity }) {
  const [local, setLocal] = useState(() => readLocalTransfers(mode, owner));
  const [remote, setRemote] = useState<ObservedTransfer[]>([]);
  const [authenticated, setAuthenticated] = useState<boolean>();
  const [signing, setSigning] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const credited = useRef(new Set<string>());
  useEffect(() => watchLocalTransfers(() => setLocal(readLocalTransfers(mode, owner))), [mode, owner]);
  useEffect(() => pollWhenVisible(async signal => {
    try {
      const [result] = await Promise.allSettled([syncFundingRecords(mode, owner, signal), recoverLocalDeposits(mode, owner, signal)]);
      if (result.status !== 'fulfilled') throw result.reason;
      const response = result.value;
      if (!signal.aborted) {
        setRemote(response.items);
        setAuthenticated(response.authenticated);
        setSyncError('');
      }
      return response.authenticated || readLocalTransfers(mode, owner).some(row => row.ambiguous) ? 15_000 : 45_000;
    } catch (reason) {
      if (!signal.aborted) setSyncError(displayError(reason, '暂时无法刷新充提进度。'));
      return 8_000;
    }
  }), [mode, owner, refresh]);

  async function signIn() {
    setSigning(true);
    setError('');
    try {
      if (await fundingWalletChain(getProvider, owner) !== fundingRoutes[mode].chain.id) {
        await switchFundingChain(getProvider, owner, mode);
      }
      await enableFundingTracking(mode, owner, getProvider);
      setAuthenticated(true);
      setSyncError('');
      setRefresh(v => v + 1);
    } catch (reason) {
      setError(displayError(reason, '无法同步充提记录，请稍后再试。'));
    } finally { setSigning(false); }
  }

  const observed = new Set(remote.map(transferKey));
  const rows = [
    ...remote.map(row => ({
      key: transferKey(row), direction: row.direction, createdAt: row.createdAt, status: row.status, amount: row.amount,
      confirmedAmount: row.receivedAmount, hash: row.direction === 'deposit' ? row.sourceTxHash : row.destinationTxHash,
      nonce: row.direction === 'withdrawal' ? row.coreNonce : undefined,
    })),
    ...local.filter(row => !observed.has(row.key)).map(row => ({
      key: row.key, direction: row.direction, createdAt: row.createdAt,
      status: (row.rejected ? 'failed' : row.ambiguous ? 'needs_review' : row.sourceConfirmed ? 'source_confirmed' : 'submitted') as TransferStatus,
      amount: row.amount, confirmedAmount: undefined,
      hash: 'sourceTxHash' in row ? row.sourceTxHash : undefined,
      nonce: 'coreNonce' in row ? row.coreNonce : undefined,
    })),
  ].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const focusKey = focus && transferKey(focus);
  const selected = rows.find(row => row.key === focusKey);
  const shown = focus ? (selected ? [selected] : []) : rows;
  const stage = selected?.status ?? 'submitted';

  useEffect(() => {
    let changed = false;
    for (const row of remote) {
      if (row.status !== 'credited' || credited.current.has(row.id)) continue;
      credited.current.add(row.id);
      changed = true;
    }
    if (changed) onBalanceChange();
  }, [remote, onBalanceChange]);

  return <div className="funding-history">
    {focus && <ol className="funding-steps" aria-label="充提阶段">
      <li data-done>已发起</li>
      <li data-done={stage === 'source_confirmed' || stage === 'bridging' || stage === 'credited'}>链上处理</li>
      <li data-done={stage === 'credited'}>已到账</li>
    </ol>}
    <div className="funding-history-tools">
      <div><strong>{fundingRoutes[mode].chain.name}</strong>
        <p>{authenticated === false ? '可验证钱包以同步链上进度和跨设备记录。' : '进度以链上确认和到账记录为准。'}</p>
      </div>
      <div className="funding-history-actions">
        {focus && <Button onClick={onHistory} disabled={signing}>全部记录</Button>}
        {authenticated === false
          ? <Button type="primary" loading={signing} onClick={() => void signIn()}>验证钱包并同步</Button>
          : <Button icon={<RefreshCw size={14} />} onClick={() => setRefresh(v => v + 1)}>刷新进度</Button>}
      </div>
    </div>
    {error && <Alert type="warning" showIcon title={error} />}
    {focus && stage === 'needs_review' && <Alert type="warning" showIcon title="提交结果待核查"
      description="请根据后续确认结果核对这笔请求，避免重复提交。" />}
    {syncError && <Alert type="warning" showIcon title={syncError}
      action={<Button onClick={() => setRefresh(v => v + 1)}>重试</Button>} />}
    {shown.length === 0 ? syncError ? null : authenticated === undefined ? <EmptyState title="正在查询充提记录" loading />
      : authenticated ? <EmptyState title="暂无充提记录" icon={FileClock} description="提交充值或提现后，可在这里查看进度。" />
        : <EmptyState title="尚未同步充提记录" icon={Wallet} description="验证钱包后可同步历史进度。" />
      : <ul className="funding-history-list">
        {shown.map(row => <li key={row.key}>
          <div><strong>{row.direction === 'deposit' ? '存入保证金' : '提取 USDC'}</strong>
            <span>{dateFormatter.format(new Date(row.createdAt))}</span></div>
          <div><Tag color={stageColor[row.status]}>{stageText[row.status]}</Tag>
            <span>{row.confirmedAmount ? '到账 ' + money(row.confirmedAmount) : row.amount ? money(row.amount) : '金额核对中'}</span></div>
          {(row.hash || row.nonce) && <div className="funding-identifiers">
            {row.hash && <a href={formatFundingLink(mode, row.hash)} target="_blank" rel="noreferrer" title={row.hash}>{row.hash.slice(0, 10)}…{row.hash.slice(-6)}</a>}
            {row.nonce && <span>提现编号 {row.nonce}</span>}
          </div>}
        </li>)}
      </ul>}
  </div>;
}

export default function FundingDialog({ mode, owner, view, availability, getProvider, onClose, onHistory,
  onRefreshAvailability, onBalanceChange }: Props) {
  const [amount, setAmount] = useState('');
  const [balance, setBalance] = useState<string>();
  const [chainId, setChainId] = useState<number>();
  const [quote, setQuote] = useState<FundingQuote>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState<TransferIdentity>();
  const [signing, setSigning] = useState('');
  const locked = useRef(false);
  const quoteAbort = useRef<AbortController | undefined>(undefined);
  const route = fundingRoutes[mode];
  const deposit = view === 'deposit';
  const enabled = deposit ? availability?.depositEnabled : availability?.withdrawEnabled;
  const direction = deposit ? '存入保证金' : '提取 USDC';
  const connectedToChain = chainId === route.chain.id;
  const showProgress = view === 'history' || Boolean(submitted);
  let parsedAmount = 0n;
  let parsedBalance: bigint | undefined;
  try { parsedAmount = parseUSDC(amount.trim()); } catch { /* Wait for a valid amount. */ }
  try { if (balance !== undefined) parsedBalance = parseUSDC(balance); } catch { /* The transaction will recheck the balance. */ }
  const validAmount = parsedAmount > 0n;
  const invalidAmount = Boolean(amount.trim()) && !validAmount;
  const insufficientBalance = validAmount && parsedBalance !== undefined && parsedAmount > parsedBalance;
  const amountMessage = invalidAmount ? '输入大于零的金额，最多 6 位小数。'
    : insufficientBalance ? (deposit ? '钱包中的原生 USDC 余额不足。' : '金额超过当前可提余额。')
      : !deposit && parsedBalance === 0n ? '当前交易账户暂无可提取的 USDC。' : undefined;

  useEffect(() => {
    if (showProgress || !enabled) return;
    return pollWhenVisible(async signal => {
      const results = await Promise.allSettled([
        fundingWalletChain(getProvider, owner),
        deposit ? readFundingBalance(mode, owner) : readWithdrawableBalance(mode, owner, signal),
      ]);
      if (signal.aborted) return 15_000;
      setChainId(results[0]?.status === 'fulfilled' ? results[0].value : undefined);
      setBalance(results[1]?.status === 'fulfilled' ? results[1].value : undefined);
      return 15_000;
    });
  }, [mode, owner, showProgress, enabled, deposit, getProvider]);
  useEffect(() => () => quoteAbort.current?.abort(), []);
  useEffect(() => {
    if (!quote || busy) return;
    const timer = setTimeout(() => {
      setQuote(undefined);
      setError('报价已过期，请重新获取。');
    }, Math.max(0, quote.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [quote, busy]);

  function changeAmount(next: string) {
    quoteAbort.current?.abort();
    setAmount(next);
    setQuote(undefined);
    setError('');
  }

  async function estimate() {
    if (view === 'history' || !enabled || !validAmount || insufficientBalance || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setQuote(undefined);
    const abort = new AbortController();
    quoteAbort.current?.abort();
    quoteAbort.current = abort;
    try {
      setQuote(await getFundingQuote(mode, view, owner, amount.trim(), abort.signal));
    } catch (reason) {
      if (!abort.signal.aborted) setError(displayError(reason, '暂时无法获取报价。'));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  async function switchChain() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      await switchFundingChain(getProvider, owner, mode);
      setChainId(route.chain.id);
    } catch (reason) {
      setError(displayError(reason, '无法切换网络，请在钱包中切换后重试。'));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  async function send() {
    if (view === 'history' || !enabled || !quote || insufficientBalance || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setSigning(deposit ? '等待钱包授权 USDC' : '等待钱包确认提现');
    let attempt: DepositAttempt | undefined;
    let nonce: string | undefined;
    try {
      await withFundingLock(mode, owner, view, async () => {
        if (deposit) {
          const hash = await submitFundingDeposit(quote, getProvider, current => {
            attempt = current;
            recordDepositAttempt(mode, owner, current, quote.amount);
            setSigning('等待钱包确认充值交易');
          });
          if (!fundingHash.test(hash)) throw new FundingError('钱包暂未返回可核对的交易哈希。');
          recordFundingTransfer(mode, owner, { direction: 'deposit', sourceTxHash: hash }, quote.amount);
          if (attempt) removeLocalTransfer(mode, owner, 'attempt/' + attempt.authNonce);
          setSubmitted({ direction: 'deposit', sourceTxHash: hash });
        } else {
          await submitFundingWithdrawal(quote, getProvider, current => {
            nonce = current;
            recordFundingTransfer(mode, owner, { direction: 'withdrawal', coreNonce: current }, quote.amount, true);
            setSigning('正在提交提现请求');
          }, rejected => {
            removeLocalTransfer(mode, owner, 'withdrawal/' + rejected);
            nonce = undefined;
          });
          if (nonce) {
            markWithdrawalAccepted(mode, owner, nonce);
            setSubmitted({ direction: 'withdrawal', coreNonce: nonce });
          }
        }
      });
    } catch (reason) {
      if (attempt && walletDeclined(reason)) removeLocalTransfer(mode, owner, 'attempt/' + attempt.authNonce);
      if (nonce) setSubmitted({ direction: 'withdrawal', coreNonce: nonce });
      setError((attempt && !walletDeclined(reason)) || nonce
        ? '提交结果待核查。请在充提进度核对，避免重复提交。'
        : displayError(reason, '操作暂未完成，请核对钱包余额、网络和费用后重试。'));
      setQuote(undefined);
    } finally {
      locked.current = false;
      setBusy(false);
      setSigning('');
    }
  }

  const title = showProgress ? (view === 'history' ? '充提进度' : direction + '进度') : (
    <span className="funding-heading">
      <span className="funding-emblem">{deposit ? <CircleDollarSign size={25} aria-hidden /> : <ArrowUpFromLine size={25} aria-hidden />}</span>
      <span>
        <strong>{direction}</strong>
        <span className="funding-subtitle">{deposit ? '从 Arbitrum 钱包存入 Hyperliquid 交易账户' : '从交易账户提取至当前连接的钱包'}</span>
      </span>
    </span>
  );

  return <Modal title={title} open centered width={showProgress ? 560 : 480}
    footer={null} closable={!busy} keyboard={!busy} mask={{ closable: !busy }}
    onCancel={busy ? undefined : onClose} className={'sprout-funding-modal' + (view === 'withdraw' ? ' funding-withdraw-modal' : '')}>
    {showProgress ? <FundingHistory mode={mode} owner={owner} getProvider={getProvider}
      focus={submitted} onHistory={onHistory} onBalanceChange={onBalanceChange} /> : <div className="funding-form">
      <FundingDestination owner={owner} deposit={deposit} network={route.chain.name} testnet={mode === 'testnet'} />
      {enabled ? <>
          <div className="funding-amount-section" data-amount-warning={invalidAmount || insufficientBalance || undefined}>
            <div className="funding-amount-heading">
              <label htmlFor="funding-amount">{deposit ? '充值金额' : '提现金额'}</label>
              <span className="funding-balance">{deposit ? '钱包余额' : '单笔可提余额'} <strong>{balance === undefined ? '待查询' : money(balance)}</strong></span>
            </div>
            <Input id="funding-amount" className="funding-amount-input" inputMode="decimal" placeholder="0.00" value={amount} maxLength={20}
              suffix={<span className="funding-amount-unit">USDC</span>} disabled={busy}
              status={invalidAmount ? 'error' : insufficientBalance ? 'warning' : undefined}
              aria-describedby={amountMessage ? 'funding-amount-help' : undefined}
              onChange={event => changeAmount(event.target.value)} />
            {amountMessage && <p id="funding-amount-help" className={invalidAmount || insufficientBalance ? 'funding-amount-help' : 'funding-balance-note'}
              role="status">{amountMessage}</p>}
          </div>
          {quote && <dl className="funding-details funding-fee-breakdown">
            <div className="funding-quote-total"><dt>预计到账</dt><dd><strong>{money(quote.netAmount)}</strong></dd></div>
            {!deposit && <div><dt>资金来源</dt><dd>{quote.sourceDex === 'spot' ? '现货或统一账户' : '原生永续账户'}</dd></div>}
            <div><dt>转发费</dt><dd>{money(quote.feeBreakdown.forwarding)}</dd></div>
            <div><dt>协议费</dt><dd>{money(quote.feeBreakdown.protocol)}</dd></div>
            {quote.feeBreakdown.activation !== '0' && <div><dt>{deposit ? '账户激活费' : '激活费预留'}</dt><dd>{money(quote.feeBreakdown.activation)}</dd></div>}
          </dl>}
          {deposit && <p className="funding-network-note">网络 Gas 以钱包报价为准。</p>}
        </> : <Alert type="info" showIcon title={availability ? direction + '当前未开放' : '暂时无法核对充提配置'}
          description={disabledFundingDescription(deposit, availability)}
          action={<Button onClick={onRefreshAvailability}>刷新配置</Button>} />}
        {error && <Alert type="warning" showIcon title={error} />}
        {signing && <p className="funding-secondary" role="status">{signing}</p>}
        <div className="funding-actions">
          <Button icon={<FileClock size={15} />} onClick={onHistory} disabled={busy}>充提进度</Button>
          {enabled && (quote
            ? (connectedToChain ? <Button type="primary" loading={busy} icon={deposit ? <ArrowDownToLine size={14} /> : <ArrowUpFromLine size={14} />}
              disabled={insufficientBalance} onClick={() => void send()}>{deposit ? '签名并充值' : '签名并提现'}</Button>
              : <Button type="primary" loading={busy} onClick={() => void switchChain()}>切换到 {route.chain.name}</Button>)
            : <Button type="primary" loading={busy} disabled={!validAmount || insufficientBalance} onClick={() => void estimate()}>
              {deposit ? '获取报价' : '获取提现报价'}
            </Button>)}
        </div>
      </div>}
  </Modal>;
}
