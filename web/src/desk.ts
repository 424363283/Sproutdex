import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ExchangeSingleWalletConfig } from '@nktkas/hyperliquid/api/exchange';
import Decimal from 'decimal.js';
import type { WalletConnection } from './wallet';
import { useAccount } from './account';
import { useAccountInfo } from './account-center-data';
import { DEMO_ACCOUNT, simulateOrder } from './demo';
import { pollWhenVisible } from './market';
import { ACTION_WINDOW_MS, EMPTY_ACCOUNT, type Address, type Book, type Draft, type LiveMode, type Market, type Mode, type OpenOrder, type OrderIntent, type ServiceFee, type Side, type SymbolName, type TradeFees } from './types';
import { makeIntent } from './order';

type Pending = { id: Address | number; symbol: SymbolName; type: 'order' | 'cancel'; until: number; missing?: boolean; protection?: boolean };
type Notice = { kind: 'success' | 'error' | 'info'; text: string };
type FeeApproval = { scope: string; validUntil: number };
type FeeState = { serviceFee: ServiceFee | null | undefined; feeScope?: string; feeApproval?: FeeApproval };
const feeCheckInterval = 45_000;
const feeCheckValidity = 60_000;
const storageKey = (mode: LiveMode, owner: Address) => 'vector:' + mode + ':pending:' + owner;
const readSpotBalance = async (mode: LiveMode, owner: Address, signal: AbortSignal) =>
  (await import('./hyperliquid')).fetchFundingBalances(mode, owner, signal);
const readAccountMode = async (mode: LiveMode, owner: Address, signal: AbortSignal) =>
  (await import('./hyperliquid')).fetchAccountAbstraction(mode, owner, signal);
type Leverage = {
  value: number;
  type: 'cross' | 'isolated';
  availableToTrade?: [string, string];
};

function effectiveOrderFee(config: ServiceFee | null | undefined, scope: string | undefined, approval: FeeApproval | undefined, reduceOnly: boolean) {
  if (config && approval && approval.scope === scope && approval.validUntil > Date.now()) return config;
  return config === null || reduceOnly ? null : undefined;
}

function predictionFee({ serviceFee, feeScope, feeApproval }: FeeState, side: Side) {
  // HIP-4 mainnet documents Builder Fees for sells. Preserve exits when the fee policy is unavailable.
  return side === 'sell' && serviceFee ? effectiveOrderFee(serviceFee, feeScope, feeApproval, false) : null;
}

function reviewedOrderFee(fee: ServiceFee | null | undefined, reviewed: ServiceFee | null | undefined) {
  if (fee === undefined) throw new Error('请先确认 Sprout 服务费。');
  if (fee !== reviewed) throw new Error('服务费状态已更新，请核对费率后重新下单。');
  return fee ?? undefined;
}

function readPending(mode: LiveMode, owner: Address): Pending[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey(mode, owner)) ?? '[]');
    return Array.isArray(value) ? value.filter((p: Pending) => p && (p.type === 'order' || p.type === 'cancel') &&
      (typeof p.id === 'number' || /^0x[0-9a-f]{32}$/.test(p.id)) && Number.isFinite(p.until)).slice(0, 20) : [];
  } catch { return []; }
}

function writePending(mode: LiveMode, owner: Address, items: Pending[]) {
  try { sessionStorage.setItem(storageKey(mode, owner), JSON.stringify(items)); } catch { /* The current tab still reconciles in memory. */ }
}

type RememberedWallet = { connectorId: string; address: Address };
const rememberedWalletKey = (mode: LiveMode) => 'sprout:wallet:' + mode;

function readRememberedWallet(mode: LiveMode): RememberedWallet | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(rememberedWalletKey(mode)) ?? 'null') as Partial<RememberedWallet> | null;
    if (typeof saved?.connectorId === 'string' && typeof saved.address === 'string' && /^0x[0-9a-f]{40}$/.test(saved.address)) {
      return { connectorId: saved.connectorId, address: saved.address };
    }
  } catch { /* The browser can block access to storage. */ }
}

function rememberWallet(mode: LiveMode, connection?: WalletConnection, address?: Address) {
  try {
    const key = rememberedWalletKey(mode);
    if (connection && address) localStorage.setItem(key, JSON.stringify({ connectorId: connection.connector.id, address }));
    else localStorage.removeItem(key);
  } catch { /* The connected wallet remains available in the current page. */ }
}

export function useTradeDesk(mode: Mode, selected: Market | undefined, serviceFee: ServiceFee | null | undefined, restoreEnabled: boolean) {
  const [address, setAddress] = useState<Address>();
  const activeAddress = useRef<Address | undefined>(undefined);
  const wallet = useRef<WalletConnection | undefined>(undefined);
  const getFundingProvider = useCallback((owner: Address) => activeAddress.current === owner ? wallet.current?.provider : undefined, []);
  const disconnecting = useRef<Promise<void> | undefined>(undefined);
  const epoch = useRef(0);
  const key = useRef<ExchangeSingleWalletConfig | undefined>(undefined);
  const authorizedNetwork = useRef<LiveMode | undefined>(undefined);
  const lock = useRef<symbol | undefined>(undefined);
  const pendingRef = useRef<Pending[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restoringWallet, setRestoringWallet] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [fees, setFees] = useState<TradeFees>();
  const [feeApproval, setFeeApproval] = useState<FeeApproval>();
  const [walletUsed, setWalletUsed] = useState(false);
  const [orderTimes, setOrderTimes] = useState<number[]>([]);
  const [demo, setDemo] = useState(DEMO_ACCOUNT);
  const [demoActive, setDemoActive] = useState(false);
  const counter = useRef(1000);
  const [leverageByCoin, setLeverageByCoin] = useState<Record<string, Leverage>>({});
  const leverageRevision = useRef<Record<string, number>>({});
  const [balanceRefresh, setBalanceRefresh] = useState(0);
  const live = useAccount(mode, address, selected?.dex);
  const spot = useAccountInfo(mode, address, readSpotBalance, 30_000, balanceRefresh);
  const abstraction = useAccountInfo(mode, address, readAccountMode, 60_000, balanceRefresh);
  const accountMode = abstraction.data ?? (spot.data?.portfolioMarginEnabled ? 'portfolioMargin' : undefined);
  const account = mode === 'demo' ? demo : address ? live.data : EMPTY_ACCOUNT;
  const feeScope = serviceFee && address ? [mode, address, serviceFee.recipient, serviceFee.rateTenthsBps].join('/') : undefined;
  const confirmed = feeScope !== undefined && feeApproval?.scope === feeScope;
  const feeState = useRef<FeeState>({ serviceFee, feeScope, feeApproval });
  useLayoutEffect(() => { feeState.current = { serviceFee, feeScope, feeApproval }; }, [serviceFee, feeScope, feeApproval]);

  function orderServiceFee(reduceOnly: boolean): ServiceFee | null | undefined {
    return effectiveOrderFee(serviceFee, feeScope, feeApproval, reduceOnly);
  }

  function predictionOrderServiceFee(side: Side) {
    return predictionFee({ serviceFee, feeScope, feeApproval }, side);
  }

  useEffect(() => {
    if (!confirmed || !feeScope || !serviceFee || !address || mode === 'demo') return;
    return pollWhenVisible(async signal => {
      try {
        const { readServiceFeeApproval } = await import('./hyperliquid');
        if (signal.aborted) return feeCheckInterval;
        const cap = await readServiceFeeApproval(mode, address, serviceFee.recipient, signal);
        if (!signal.aborted) setFeeApproval(previous => previous?.scope !== feeScope ? previous :
          Number.isSafeInteger(cap) && cap >= serviceFee.rateTenthsBps ? { scope: feeScope, validUntil: Date.now() + feeCheckValidity } : undefined);
      } catch {
        if (!signal.aborted) setFeeApproval(previous => previous?.scope === feeScope ? undefined : previous);
      }
      return feeCheckInterval;
    });
  }, [address, confirmed, feeScope, mode, serviceFee]);

  useEffect(() => () => {
    epoch.current++;
    key.current = undefined;
    activeAddress.current = undefined;
  }, []);

  const setWalletIdentity = useCallback((next?: Address) => {
    epoch.current++;
    key.current = undefined;
    lock.current = undefined;
    activeAddress.current = next;
    const items = next && mode !== 'demo' ? readPending(mode, next) : [];
    pendingRef.current = items;
    setPending(items);
    setAddress(next);
    setAuthorized(false);
    setBusy(false);
    setNotice(undefined);
    setFees(undefined);
    setFeeApproval(undefined);
    setOrderTimes([]);
    setLeverageByCoin({});
    leverageRevision.current = {};
  }, [mode]);

  useEffect(() => {
    if (mode === 'demo' || !restoreEnabled || !readRememberedWallet(mode)) return;
    const network = mode;
    const controller = new AbortController();
    let refresh: (() => void) | undefined;
    let unwatch: (() => void) | undefined;
    void import('./wallet').then(({ restoreWalletConnection, watchWalletConnectors }) => {
      if (controller.signal.aborted) return;
      refresh = () => {
        if (wallet.current || lock.current || controller.signal.aborted) return;
        const saved = readRememberedWallet(network);
        if (!saved) return;
        const token = Symbol();
        lock.current = token;
        setRestoringWallet(true);
        const generation = epoch.current;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
        function finish() {
          if (lock.current === token) {
            lock.current = undefined;
            setRestoringWallet(false);
          }
        }
        signal.addEventListener('abort', finish, { once: true });
        void restoreWalletConnection(saved.connectorId, saved.address, signal).then(connection => {
          if (!connection || signal.aborted || generation !== epoch.current) return;
          wallet.current = connection;
          setWalletUsed(true);
          finish();
          setWalletIdentity(saved.address);
        }).catch(() => {
          // A locked or late wallet can be retried when the browser refocuses.
        }).finally(() => {
          signal.removeEventListener('abort', finish);
          finish();
        });
      };
      unwatch = watchWalletConnectors(refresh);
      window.addEventListener('focus', refresh);
      window.addEventListener('ethereum#initialized', refresh);
      window.dispatchEvent(new Event('eip6963:requestProvider'));
      refresh();
    }).catch(() => {});
    return () => {
      controller.abort();
      unwatch?.();
      if (refresh) {
        window.removeEventListener('focus', refresh);
        window.removeEventListener('ethereum#initialized', refresh);
      }
    };
  }, [mode, restoreEnabled, setWalletIdentity]);

  useEffect(() => {
    if (mode === 'demo' || !walletUsed) return;
    let disposed = false;
    let unwatch: (() => void) | undefined;
    void import('./wallet').then(({ walletConfig, watchConnections, safeAddress }) => {
      if (disposed) return;
      unwatch = watchConnections(walletConfig, {
        onChange(connections, previous) {
          const active = wallet.current;
          if (!active) return;
          const account = connections.find(connection => connection.connector.uid === active.connector.uid);
          if (!account) {
            wallet.current = undefined;
            setWalletIdentity();
            return;
          }
          const next = safeAddress(account.accounts[0]);
          const oldChain = previous.find(connection => connection.connector.uid === active.connector.uid)?.chainId;
          if (next && next !== activeAddress.current) rememberWallet(mode, active, next);
          if (next !== activeAddress.current || account.chainId !== oldChain) setWalletIdentity(next);
        },
      });
    }).catch(() => {});
    return () => { disposed = true; unwatch?.(); };
  }, [mode, walletUsed, setWalletIdentity]);

  function register(items: Pending[]) {
    const owner = activeAddress.current;
    if (owner && mode !== 'demo') writePending(mode, owner, items);
    pendingRef.current = items;
    setPending(items);
  }

  function settle(id: Pending['id'], text: string) {
    const pending = pendingRef.current.find(item => item.id === id);
    if (!pending) return;
    register(pendingRef.current.filter(item => item.id !== id));
    setNotice({ kind: 'info', text: text + (pending.protection ? ' 附带止盈止损请在委托中核对。' : '') });
  }

  useEffect(() => {
    for (const item of pendingRef.current) {
      const update = live.updates.find(event => item.type === 'order' ? event.order.cloid === item.id : event.order.oid === item.id);
      if (update && (item.type === 'order' || update.status !== 'open')) {
        settle(item.id, '链上已确认委托状态 · ' + orderStatusLabel(update.status));
      } else if (item.type === 'order' && live.data.orders.some(order => order.cloid === item.id)) {
        settle(item.id, '已确认链上挂单。');
      } else if (item.type === 'order' && live.data.fills.some(fill => fill.cloid === item.id)) {
        settle(item.id, '已收到链上成交记录。');
      }
    }
  }, [live.updates, live.data.orders, live.data.fills]);

  const verifying = pending.some(item => !item.missing);
  useEffect(() => {
    if (mode === 'demo' || !address || !verifying) return;
    const network = mode;
    const abort = new AbortController();
    const user = address;
    const generation = epoch.current;
    let checking = false;
    async function verify() {
      if (checking || abort.signal.aborted) return;
      const item = pendingRef.current.find(p => !p.missing);
      if (!item) return;
      checking = true;
      try {
        const { fetchOrderStatus } = await import('./hyperliquid');
        if (abort.signal.aborted) return;
        const response = await fetchOrderStatus(network, user, item.id, abort.signal);
        if (abort.signal.aborted || generation !== epoch.current) return;
        if (response.status === 'order') {
          const status = response.order.status;
          if (item.type === 'order' || status !== 'open') {
            settle(item.id, '链上已确认委托状态 · ' + orderStatusLabel(status));
          } else if (Date.now() >= item.until + 5000) {
            settle(item.id, '订单仍在挂单列表，可重新撤单。');
          }
        } else if (Date.now() >= item.until + 5000 && pendingRef.current.some(p => p.id === item.id)) {
          register(pendingRef.current.map(p => p.id === item.id ? { ...p, missing: true } : p));
        }
      } catch {
        // Only the status read is retried. Signed writes are submitted once.
      } finally { checking = false; }
    }
    const timer = setInterval(verify, 3000);
    return () => { clearInterval(timer); abort.abort(); };
  }, [mode, address, verifying]);

  const coin = selected?.symbol;
  useEffect(() => {
    if (mode === 'demo' || !address || !coin) return;
    return pollWhenVisible(async signal => {
      const revision = leverageRevision.current[coin];
      try {
        const { fetchLeverage } = await import('./hyperliquid');
        if (signal.aborted) return 15_000;
        const info = await fetchLeverage(mode, address, coin, signal);
        if (!signal.aborted && leverageRevision.current[coin] === revision) {
          setLeverageByCoin(old => ({ ...old, [coin]: { ...info.leverage, availableToTrade: info.availableToTrade } }));
        }
      } catch { /* Preserve the last known leverage until the market sync recovers. */ }
      return 15_000;
    });
  }, [mode, address, coin, live.fresh]);

  useEffect(() => {
    if (mode === 'demo' || !address) return;
    const abort = new AbortController();
    void import('./hyperliquid').then(async ({ fetchTradeFees }) => {
      if (abort.signal.aborted) return;
      const rates = await fetchTradeFees(mode, address, abort.signal);
      if (!abort.signal.aborted) setFees(rates);
    }).catch(() => {});
    return () => abort.abort();
  }, [mode, address]);

  async function run(task: (generation: number) => Promise<void>) {
    if (lock.current) return false;
    const token = Symbol();
    lock.current = token;
    const current = epoch.current;
    setBusy(true);
    setNotice(undefined);
    try {
      await task(current);
      return current === epoch.current;
    } catch (error) {
      const text = await import('./hyperliquid').then(({ tradeError }) => tradeError(error, mode))
        .catch(() => '交易请求暂不可用，请重试。');
      if (current === epoch.current) setNotice({ kind: 'error', text });
      return false;
    } finally {
      if (lock.current === token) {
        lock.current = undefined;
        setBusy(false);
      }
    }
  }

  async function connect(choice?: WalletConnection) {
    if (mode === 'demo') {
      setDemoActive(true);
      return true;
    }
    if (!choice) return false;
    setWalletUsed(true);
    const { connector, provider } = choice;
    let connected = false;
    await run(async current => {
      const { connectWallet, disconnectWallet, getConnections, safeAddress, UserRejectedRequestError, walletConfig } = await import('./wallet');
      await disconnecting.current;
      if (await connector.getProvider() !== provider) {
        throw new Error('钱包连接状态已变更，请重新打开钱包列表。');
      }
      const existing = getConnections(walletConfig).find(connection => connection.connector.uid === connector.uid);
      let owner: Address | undefined;
      try {
        const { accounts } = existing ?? await connectWallet(walletConfig, { connector });
        owner = safeAddress(accounts[0]);
      } catch (error) {
        if (error instanceof UserRejectedRequestError) throw new Error('已取消钱包连接。');
        throw error;
      }
      if (!owner) {
        await disconnectWallet(walletConfig, { connector });
        throw new Error('钱包未提供账户地址。');
      }
      if (current === epoch.current) {
        wallet.current = choice;
        rememberWallet(mode, choice, owner);
        setWalletIdentity(owner);
        connected = true;
      }
    });
    return connected;
  }

  function disconnect() {
    if (mode === 'demo') {
      setDemoActive(false);
      return;
    }
    const active = wallet.current;
    wallet.current = undefined;
    rememberWallet(mode);
    setWalletIdentity();
    if (active) disconnecting.current = import('./wallet').then(({ disconnectWallet, walletConfig }) =>
      disconnectWallet(walletConfig, { connector: active.connector })).catch(() => {});
  }

  async function authorizeSession(network: LiveMode, current: number) {
    const { signIn } = await import('./hyperliquid');
    if (current !== epoch.current) return undefined;
    const provider = wallet.current?.provider;
    const owner = activeAddress.current;
    if (!owner || !provider) throw new Error('请先连接钱包。');
    const session = await signIn(network, provider, owner);
    if (current !== epoch.current) return undefined;
    key.current = session;
    authorizedNetwork.current = network;
    setAuthorized(true);
    return session;
  }

  function authorize() {
    if (mode === 'demo') return;
    void run(async current => {
      if (await authorizeSession(mode, current) && current === epoch.current) {
        setNotice({ kind: 'success', text: '当前浏览器会话已获得交易授权。' });
      }
    });
  }

  function approveServiceFee(scope: string) {
    if (mode === 'demo') return;
    void run(async current => {
      const policy = feeState.current.serviceFee;
      const provider = wallet.current?.provider;
      const owner = activeAddress.current;
      const isCurrent = () => current === epoch.current && scope === feeState.current.feeScope;
      if (!isCurrent() || !policy || !provider || !owner) return;
      const { authorizeServiceFee, readServiceFeeApproval } = await import('./hyperliquid');
      let cap = await readServiceFeeApproval(mode, owner, policy.recipient);
      if (!isCurrent()) return;
      if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('无法核对服务费授权，请重试。');
      if (cap < policy.rateTenthsBps) {
        await authorizeServiceFee(mode, provider, owner, policy);
        if (!isCurrent()) return;
        cap = await readServiceFeeApproval(mode, owner, policy.recipient);
      }
      if (!isCurrent()) return;
      if (!Number.isSafeInteger(cap) || cap < policy.rateTenthsBps) throw new Error('链上服务费授权尚未确认，请重试。');
      setFeeApproval({ scope, validUntil: Date.now() + feeCheckValidity });
      setNotice({ kind: 'success', text: '服务费授权已确认，可以提交委托。' });
    });
  }

  function place(draft: Draft, market: Market, book: Book | undefined, stale: boolean) {
    void run(async current => {
      const intent = makeIntent(draft, market, book, stale);
      if (mode === 'demo') {
        if (intent.protection) throw new Error('模拟模式暂不执行附带止盈止损。');
        const result = simulateOrder(account, intent, book, ++counter.current, leverageByCoin[market.symbol]?.value ?? 1);
        setDemo(result.data);
        setNotice({ kind: 'success', text: result.resting ? '模拟限价单已挂单。' : '模拟成交 · ' + result.executed + ' ' + market.symbol });
        return;
      }
      const session = key.current;
      if (!session) throw new Error('请先授权交易。');
      if (pendingRef.current.some(p => p.type === 'order')) throw new Error('先确认上一笔订单的状态。');
      const reviewedFee = orderServiceFee(intent.reduceOnly);
      await submitIntent(current, session, intent, market.symbol, () => {
        const latest = feeState.current;
        const fee = effectiveOrderFee(latest.serviceFee, latest.feeScope, latest.feeApproval, intent.reduceOnly);
        return reviewedOrderFee(fee, reviewedFee);
      });
    });
  }

  async function submitIntent(current: number, session: ExchangeSingleWalletConfig, intent: OrderIntent, label: string, readFee?: () => ServiceFee | undefined) {
    const { definiteFailure, sendOrder, serviceFeeRejected } = await import('./hyperliquid');
    if (current !== epoch.current || session !== key.current) return;
    if (pendingRef.current.some(p => p.type === 'order')) throw new Error('先确认上一笔订单的状态。');
    const fee = readFee?.();
    const item: Pending = { id: intent.cloid, symbol: intent.symbol, type: 'order', until: Date.now() + ACTION_WINDOW_MS, ...(intent.protection && { protection: true }) };
    register([...pendingRef.current, item]);
    try {
      const submitted = performance.now();
      const result = await sendOrder(session, intent, item.until, fee);
      if (current !== epoch.current) return;
      const latency = performance.now() - submitted;
      setOrderTimes(old => [...old, latency].slice(-100));
      if (!pendingRef.current.some(p => p.id === item.id)) return;
      if (result.kind === 'pending') {
        setNotice({ kind: 'info', text: '订单已提交，正在查询链上状态。' });
        return;
      }
      register(pendingRef.current.filter(p => p.id !== item.id));
      const partial = result.kind === 'filled' && new Decimal(result.size).lt(intent.size);
      const message = result.kind === 'resting' ? '限价单已挂单。'
        : (partial ? '部分成交 · ' : '成交 · ') + result.size + ' ' + label;
      const checkProtection = result.protectionIssue || (intent.protection && partial);
      setNotice(checkProtection
        ? { kind: 'info', text: message + ' 请核对附带止盈止损是否已挂出。' }
        : { kind: 'success', text: message });
    } catch (error) {
      if (current !== epoch.current || !pendingRef.current.some(p => p.id === item.id)) return;
      if (definiteFailure(error)) {
        register(pendingRef.current.filter(p => p.id !== item.id));
        if (fee && serviceFeeRejected(error)) setFeeApproval(previous => previous?.scope === feeScope ? undefined : previous);
        throw error;
      }
      setNotice({ kind: 'info', text: '提交回执未到，正在按订单 ID 对账。' });
    }
  }

  function runPrediction(owner: Address, task: (session: ExchangeSingleWalletConfig, assertCurrent: () => void) => Promise<void>) {
    return run(async current => {
      const session = key.current;
      if (!session || authorizedNetwork.current !== 'mainnet') throw new Error('请先授权主网交易。');
      function assertCurrent() {
        if (mode !== 'mainnet' || activeAddress.current !== owner || current !== epoch.current || key.current !== session) {
          throw new Error('钱包或网络已变更，请重新核对交易。');
        }
      }
      assertCurrent();
      await task(session, assertCurrent);
    });
  }

  function placePrediction(owner: Address, side: Side, prepare: () => Promise<OrderIntent>) {
    const current = epoch.current;
    const reviewedFee = predictionOrderServiceFee(side);
    const readFee = () => reviewedOrderFee(predictionFee(feeState.current, side), reviewedFee);
    return runPrediction(owner, async (session, assertCurrent) => {
      if (pendingRef.current.some(p => p.type === 'order')) throw new Error('先确认上一笔订单的状态。');
      readFee();
      const intent = await prepare();
      assertCurrent();
      if (intent.side !== side) throw new Error('委托方向已更新，请重新核对。');
      await submitIntent(current, session, intent, '份', readFee);
    });
  }

  function cancel(item: Pick<OpenOrder, 'oid'>, market: Pick<Market, 'assetId' | 'symbol'>, predictionOwner?: Address) {
    void run(async current => {
      if (mode === 'demo') {
        setDemo(old => ({ ...old, orders: old.orders.filter(order => order.oid !== item.oid) }));
        setNotice({ kind: 'success', text: '模拟委托已撤销。' });
        return;
      }
      const session = key.current;
      if (!session) throw new Error('请先授权交易。');
      if (predictionOwner && (mode !== 'mainnet' || authorizedNetwork.current !== 'mainnet' || activeAddress.current !== predictionOwner)) {
        throw new Error('钱包或网络已变更，请重新核对交易。');
      }
      if (pendingRef.current.some(p => p.id === item.oid)) throw new Error('正在确认这笔撤单。');
      const { definiteFailure, cancelOrder } = await import('./hyperliquid');
      if (current !== epoch.current) return;
      const itemPending: Pending = { id: item.oid, symbol: market.symbol, type: 'cancel', until: Date.now() + ACTION_WINDOW_MS };
      register([...pendingRef.current, itemPending]);
      try {
        await cancelOrder(session, market.assetId, item, itemPending.until);
        if (current !== epoch.current || !pendingRef.current.some(p => p.id === item.oid)) return;
        settle(item.oid, '撤单已确认。');
      } catch (error) {
        if (current !== epoch.current || !pendingRef.current.some(p => p.id === item.oid)) return;
        if (definiteFailure(error)) {
          register(pendingRef.current.filter(p => p.id !== item.oid));
          throw error;
        }
        setNotice({ kind: 'info', text: '撤单回执未到，正在核对链上状态。' });
      }
    });
  }

  function changeLeverage(market: Market, value: number, isCross: boolean) {
    return run(async current => {
      if (!Number.isInteger(value) || value < 1 || value > market.maxLeverage) throw new Error('杠杆超出该市场的范围。');
      if (isCross && market.onlyIsolated) throw new Error('此合约仅支持逐仓保证金。');
      if (mode !== 'demo') {
        const { setLeverage } = await import('./hyperliquid');
        const session = key.current ?? await authorizeSession(mode, current);
        if (!session || current !== epoch.current) return;
        await setLeverage(session, market.assetId, value, isCross);
      }
      if (current === epoch.current) {
        leverageRevision.current[market.symbol] = (leverageRevision.current[market.symbol] ?? 0) + 1;
        setLeverageByCoin(old => ({ ...old, [market.symbol]: { value, type: isCross ? 'cross' : 'isolated' } }));
        setNotice({ kind: 'success', text: '杠杆已更新为 ' + value + '×。' });
      }
    });
  }

  const refreshWalletBalances = useCallback(() => setBalanceRefresh(value => value + 1), []);

  const sorted = orderTimes.slice().sort((a, b) => a - b);
  const latency = { samples: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.50) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };

  return {
    account, latency, fees, serviceFee, feeScope, orderServiceFee, predictionOrderServiceFee, approveServiceFee,
    accountFresh: mode === 'demo' || live.fresh, address, demoActive, authorized: authorized && authorizedNetwork.current === mode,
    busy: busy || restoringWallet, restoringWallet, pending, notice,
    perpetualBalances: live.balances,
    perpetualOverviews: live.overviews, spot, abstraction, accountMode, refreshWalletBalances,
    leverage: coin ? leverageByCoin[coin] : undefined,
    connect, authorize, place, cancel, changeLeverage, getFundingProvider, placePrediction, runPrediction,
    disconnect,
    clearMissing: (id: Pending['id']) => register(pendingRef.current.filter(p => p.id !== id || !p.missing)),
  };
}

function orderStatusLabel(status: string) {
  if (status === 'open') return '挂单中';
  if (status === 'filled') return '已成交';
  if (status === 'triggered') return '已触发';
  if (/cancel/i.test(status)) return '已撤销';
  if (/reject/i.test(status)) return '已拒绝';
  return '已更新';
}

export type TradeDesk = ReturnType<typeof useTradeDesk>;
