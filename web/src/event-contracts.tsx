import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, ConfigProvider, Input, Modal, Segmented, Select, Table, notification } from 'antd';
import Decimal from 'decimal.js';
import { ArrowDownRight, ArrowUpRight, Check, CircleAlert, Plus, Settings2, Timer, Wallet } from 'lucide-react';
import { assetText } from './account-center-data';
import type { Address, LiveMode } from './types';
import type { FundingProvider } from './funding';
import { pollWhenVisible, priceText } from './market';
import { EventChart } from './event-chart';
import { EventHistory } from './event-history';
import { MobileViewTabs, revealTradingSection } from './mobile-terminal';
import { EventAssetIcon } from './event-asset-icon';
import { EventMarketPicker } from './event-market-picker';
import { EventMarketStrip } from './event-market-strip';
import { EventStreakAnimation, EventStreakCount, useEventStreak } from './event-streak';
import { buyTheme, sellTheme } from './ticket-theme';
import { useEventWalletSession, verifyEventWallet, walletNeedsVerification } from './event-wallet-session';
import {
  EventRequestError, eventAssetEnabled, eventAssetLabel, eventErrorText, eventProfitBps, eventRateRanges, eventRateText, eventRequest, fetchEventPositions,
  legacyEventAssets, readEventHistory, type EventOrderRequest, type EventAccount, type EventAction, type EventHistoryItems, type EventHistoryView,
  type EventMarket, type EventMarkets, type EventNamespace, type EventOrder, type EventSymbol,
} from './event-contracts-api';
import { EventCashFunding } from './event-cash-funding';
import './event-contracts.css';

const amounts = /^[0-9]{1,7}(\.[0-9]{1,6})?$/;
const presets = [5, 10, 25, 50];
const maxOrderDeviationBps = 10;
const noPositions: EventOrder[] = [];
const requestNotice = 'events-request';
const readNotice = 'events-read';
const mobileViews = [
  { value: 'quote', label: '行情', controls: 'phone-event-quote' },
  { value: 'history', label: '持仓', controls: 'phone-event-history' },
] as const;
const walletNotice = 'events-wallet';

type Props = { mobile?: boolean; mode: LiveMode; owner?: Address; getProvider: FundingProvider; onConnect: () => void; namespace?: EventNamespace; switchNamespace?: (value: EventNamespace) => void };
type QueuedOrder = { id: string; symbol: EventSymbol; seconds: number };

function pendingKey(owner: Address, namespace: EventNamespace, mode: LiveMode) {
  return namespace === 'events' ? 'sprout:event-request:' + owner : 'sprout:real-event-request:' + mode + ':' + owner.toLowerCase();
}

function restoreAction(namespace: EventNamespace, mode: LiveMode, owner?: Address): EventAction | undefined {
  if (!owner) return;
  try {
    const raw = sessionStorage.getItem(pendingKey(owner, namespace, mode));
    const action = raw ? JSON.parse(raw) as EventAction : undefined;
    if (action && ['/demo-credit', '/transfers', '/orders'].includes(action.path) &&
        typeof action.key === 'string' && action.body && typeof action.body === 'object') return action;
  } catch { /* Private browsing can disable storage. */ }
}

function saveAction(owner: Address, namespace: EventNamespace, mode: LiveMode, action?: EventAction) {
  try {
    if (action) sessionStorage.setItem(pendingKey(owner, namespace, mode), JSON.stringify(action));
    else sessionStorage.removeItem(pendingKey(owner, namespace, mode));
  } catch { /* The current page retains the request. */ }
}

function restoreQueuedOrders(key?: string): QueuedOrder[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (Array.isArray(stored)) return stored.filter(item =>
      item && typeof item.id === 'string' && /^\d+$/.test(item.id) &&
      typeof item.symbol === 'string' && Number.isInteger(item.seconds));
  } catch { /* The browser can block access to storage. */ }
  return [];
}

export default function EventContracts({ mobile, mode, owner, getProvider, onConnect, namespace = 'events', switchNamespace }: Props) {
  const [notify, notificationHolder] = notification.useNotification({ placement: 'topRight', top: 66, duration: 5, maxCount: 3 });
  const cash = namespace === 'real-events';
  const cashLabel = mode === 'testnet' ? '测试资金' : '实盘资金';
  const fundingLabel = cash ? cashLabel : '模拟资金';
  const unitLabel = cash ? (mode === 'testnet' ? '测试 USDC' : 'USDC') : '模拟 USDC';
  const [markets, setMarkets] = useState<EventMarkets>();
  const [marketError, setMarketError] = useState<string>();
  const [clockOffset, setClockOffset] = useState(0);
  const [clock, setClock] = useState(Date.now);
  const [preferredSymbol, setSymbol] = useState<EventSymbol>('BTC');
  const [seconds, setSeconds] = useState(300);
  const periodGroup = useId();
  const [direction, setDirection] = useState<'up' | 'down'>('up');
  const [stake, setStake] = useState('');
  const queuedKey = owner && pendingKey(owner, namespace, mode) + ':queued';
  const [queuedOrders, setQueuedOrders] = useState(() => restoreQueuedOrders(queuedKey));
  const queuedRef = useRef(queuedOrders);
  const [transferAmount, setTransferAmount] = useState('');
  const transferAmountId = useId();
  const [transferDirection, setTransferDirection] = useState<'to_event' | 'to_funding'>('to_event');
  const [fundingOpen, setFundingOpen] = useState(false);
  const [parameterSymbol, setParameterSymbol] = useState<EventSymbol>();
  const [chartOrder, setChartOrder] = useState<EventOrder>();
  const [session, setVerified] = useEventWalletSession(mode, owner);
  const verified = session === true;
  const { wins, milestone, refresh: refreshStreak } = useEventStreak(owner, namespace, verified);
  const checkingSession = Boolean(owner && session === undefined);
  const [signing, setSigning] = useState(false);
  const [account, setAccount] = useState<EventAccount>();
  const [positions, setPositions] = useState<EventOrder[]>();
  const [mobileView, setMobileView] = useState<'quote' | 'history'>('quote');
  const [view, setView] = useState<EventHistoryView>('open');
  const [cursor, setCursor] = useState('');
  const [historyItems, setHistoryItems] = useState<EventHistoryItems>();
  const [accountError, setAccountError] = useState<string>();
  const [historyError, setHistoryError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const pending = useRef(restoreAction(namespace, mode, owner));
  const [retry, setRetry] = useState(Boolean(pending.current));
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);

  const updateQueuedOrders = useCallback((update: (orders: QueuedOrder[]) => QueuedOrder[]) => {
    const orders = update(queuedRef.current);
    queuedRef.current = orders;
    setQueuedOrders(orders);
    if (queuedKey) {
      try {
        if (orders.length) sessionStorage.setItem(queuedKey, JSON.stringify(orders));
        else sessionStorage.removeItem(queuedKey);
      } catch { /* The current page retains the accepted orders. */ }
    }
  }, [queuedKey]);

  const showFilledOrder = useCallback((orderId: string, key: string) => {
    setView('open');
    setCursor('');
    setChartOrder(undefined);
    notify.success({ key, className: 'event-toast', role: 'status', title: '订单 #' + orderId + ' 已成交' });
  }, [notify]);

  useLayoutEffect(() => {
    const grid = workspace.current;
    const layout = grid?.closest('.terminal-layout');
    if (!grid || !layout) return;
    const measure = () => {
      grid.style.setProperty('--events-grid-top', Math.ceil(grid.getBoundingClientRect().top + window.scrollY) + 'px');
    };
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(layout);
    const marketHeader = grid.previousElementSibling;
    if (marketHeader) observer.observe(marketHeader);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
    };
  }, [mobile]);

  useEffect(() => {
    const tick = window.setInterval(() => setClock(Date.now()), 500);
    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => pollWhenVisible(async signal => {
    const start = Date.now();
    try {
      const data = await eventRequest<EventMarkets>('/markets', { signal, namespace });
      if (!signal.aborted) {
        setMarkets(data);
        setClockOffset(Date.parse(data.serverTime) - (start + Date.now()) / 2);
        setMarketError(undefined);
      }
      return 2000;
    } catch (error) {
      if (!signal.aborted) setMarketError(error instanceof EventRequestError && error.status === 404 ? '事件合约尚未开放。' : eventErrorText(error));
      return 5000;
    }
  }), [revision, namespace]);

  useEffect(() => {
    if (!verified || !owner) return;
    return pollWhenVisible(async signal => {
      try {
        const [wallet, orders] = await Promise.all([
          eventRequest<EventAccount>('/account', { signal, owner, namespace }), fetchEventPositions(owner, signal, namespace),
        ]);
        if (!signal.aborted) {
          setAccount(wallet);
          setPositions(orders);
          setAccountError(undefined);
          await refreshStreak(wallet.settlementCursor, signal);
        }
        return orders.length ? 2000 : 5000;
      } catch (error) {
        if (!signal.aborted) {
          if (walletNeedsVerification(error)) setVerified(false);
          else setAccountError(eventErrorText(error));
        }
        return 5000;
      }
    });
  }, [owner, verified, revision, namespace, refreshStreak]);

  useEffect(() => {
    if (!verified || !owner || !queuedOrders.length) return;
    return pollWhenVisible(async signal => {
      const results = await Promise.allSettled(queuedOrders.map(async ({ id }) => ({
        id,
        result: await eventRequest<EventOrderRequest>('/orders/requests/' + encodeURIComponent(id), { owner, namespace, signal }),
      })));
      if (signal.aborted) return 1500;
      const finished = new Set<string>();
      for (const read of results) {
        if (read.status === 'rejected') {
          if (walletNeedsVerification(read.reason)) setVerified(false);
          continue;
        }
        const { id, result } = read.value;
        const key = 'events-order-' + id;
        if (result.status === 'rejected') {
          finished.add(id);
          notify.error({ key, className: 'event-toast', title: '下单失败', description: eventErrorText(new EventRequestError(409, result.errorCode)) });
        } else if (result.orderId) {
          finished.add(id);
          showFilledOrder(result.orderId, key);
        }
      }
      if (finished.size) {
        updateQueuedOrders(orders => orders.filter(order => !finished.has(order.id)));
        setRevision(current => current + 1);
      }
      return results.some(read => read.status === 'rejected') ? 1500 : 400;
    });
  }, [owner, verified, namespace, queuedOrders, notify, showFilledOrder, setVerified, updateQueuedOrders]);

  useEffect(() => {
    if (!verified || !owner || view === 'open' || (mobile && mobileView !== 'history')) return;
    return pollWhenVisible(async signal => {
      try {
        const history = await readEventHistory(view, cursor, owner, signal, namespace);
        if (!signal.aborted) {
          setHistoryItems(history);
          setHistoryError(undefined);
        }
      } catch (error) {
        if (!signal.aborted) {
          if (walletNeedsVerification(error)) setVerified(false);
          else setHistoryError(eventErrorText(error));
        }
      }
      return 5000;
    });
  }, [owner, verified, view, cursor, revision, mobile, mobileView, namespace]);

  const readError = marketError ?? (verified ? accountError ?? historyError : undefined);
  useEffect(() => {
    if (readError) notify.warning({ key: readNotice, title: '读取事件合约失败', description: readError, className: 'event-toast' });
    else notify.destroy(readNotice);
  }, [notify, readError]);

  async function verify() {
    if (!owner || signing) return;
    const address = owner;
    setSigning(true);
    notify.destroy(walletNotice);
    try {
      await verifyEventWallet(mode, address, getProvider);
      setVerified(true);
      notify.success({ key: walletNotice, title: '钱包已验证', className: 'event-toast', role: 'status' });
    } catch (error) {
      notify.error({ key: walletNotice, title: '钱包验证未完成', description: error instanceof Error ? error.message : undefined, className: 'event-toast' });
    } finally {
      setSigning(false);
    }
  }

  async function submit(action: EventAction) {
    if (!owner || !verified || lock.current) return;
    lock.current = true;
    setBusy(true);
    notify.destroy(requestNotice);
    pending.current = action;
    saveAction(owner, namespace, mode, action);
    try {
      const result = await eventRequest<EventOrderRequest>(action.path, { owner, action, namespace });
      if (action.path === '/orders') {
        if (result.status === 'rejected') throw new EventRequestError(409, result.errorCode);
        if (result.status === 'pending' && result.requestId) {
          const { symbol, seconds } = action.body as Pick<QueuedOrder, 'symbol' | 'seconds'>;
          const id = result.requestId;
          updateQueuedOrders(orders => orders.some(order => order.id === id) ? orders : [...orders, { id, symbol, seconds }]);
        } else if (result.orderId) {
          showFilledOrder(result.orderId, requestNotice);
        } else {
          throw new EventRequestError(503);
        }
      } else {
        notify.success({
          key: requestNotice, className: 'event-toast', role: 'status',
          title: action.path === '/demo-credit' ? '模拟充值已完成' : '划转已完成',
        });
      }
      saveAction(owner, namespace, mode);
      pending.current = undefined;
      setRetry(false);
    } catch (error) {
      const auth = walletNeedsVerification(error);
      const unknown = !(error instanceof EventRequestError) || error.status >= 500 || auth;
      if (auth) setVerified(false);
      if (!unknown) {
        saveAction(owner, namespace, mode);
        pending.current = undefined;
      }
      setRetry(unknown);
      if (unknown) {
        notify.warning({
          key: requestNotice, className: 'event-toast', title: '请求待确认', duration: false,
          description: auth ? eventErrorText(error) : '暂时无法确认请求结果，请重试同一笔请求。',
          actions: <Button onClick={auth ? () => void verify() : retryAction}>{auth ? '验证钱包' : '重试同一请求'}</Button>,
        });
      } else {
        notify.error({
          key: requestNotice, className: 'event-toast', title: action.path === '/orders' ? '下单失败' : '资金操作失败',
          description: eventErrorText(error),
        });
      }
    } finally {
      setRevision(current => current + 1);
      lock.current = false;
      setBusy(false);
    }
  }

  function start(path: EventAction['path'], body: object) {
    if (!pending.current) void submit({ path, body, key: crypto.randomUUID() });
  }

  function retryAction() {
    if (pending.current) void submit(pending.current);
  }

  function navigate(kind: EventHistoryView, before = '') {
    if (view === kind && cursor === before) return;
    setView(kind);
    setCursor(before);
    setHistoryItems(undefined);
    setHistoryError(undefined);
  }

  const now = clock + clockOffset;
  const balances = verified ? account : undefined;
  const openPositions = verified ? positions : undefined;
  const items: EventHistoryItems | undefined = view === 'open'
    ? openPositions && { kind: 'orders', data: { items: openPositions } }
    : historyItems;
  const focusedOrder = chartOrder?.outcome === 'open' ? openPositions?.find(order => order.id === chartOrder.id) : chartOrder;
  const enabledMarkets = useMemo(() => markets?.markets.filter(row => row.enabled && eventAssetEnabled(markets, row.symbol)) ?? [], [markets]);
  const rateRanges = useMemo(() => eventRateRanges(enabledMarkets), [enabledMarkets]);
  const configuredAssets = markets?.assets ?? legacyEventAssets;
  const assets = markets ? configuredAssets.filter(asset => enabledMarkets.some(row => row.symbol === asset.symbol)) : configuredAssets;
  const symbol = chartOrder?.symbol ?? (assets.some(asset => asset.symbol === preferredSymbol) ? preferredSymbol : assets[0]?.symbol ?? 'BTC');
  const hasActiveSymbol = assets.length > 0 || Boolean(chartOrder);
  const selectedAsset = hasActiveSymbol ? configuredAssets.find(asset => asset.symbol === symbol) : undefined;
  const parameterAsset = assets.find(asset => asset.symbol === parameterSymbol) ?? assets[0];
  const available = enabledMarkets.filter(row => row.symbol === symbol).sort((a, b) => a.seconds - b.seconds);
  const market = available.find(row => row.seconds === seconds) ?? available.find(row => row.seconds === 300) ?? available[0];
  const quote = hasActiveSymbol ? markets?.quotes[symbol] : undefined;
  const fresh = quote && now - Date.parse(quote.observedAt) <= 5000;
  const displayedPrice = priceText(quote?.price);
  const stakeValue = amounts.test(stake) ? new Decimal(stake) : undefined;
  const maxStake = market && (balances?.riskMaxAmount ? Decimal.min(market.maxAmount, balances.riskMaxAmount) : new Decimal(market.maxAmount));
  const minStake = market && maxStake && Decimal.min(market.minAmount, maxStake);
  const validStake = minStake && stakeValue && maxStake && stakeValue.gte(minStake) && stakeValue.lte(maxStake);
  const amountsForWallet = balances?.riskMaxAmount && minStake && maxStake
    ? [...new Set([minStake.toFixed(), ...presets.filter(value => minStake.lt(value) && maxStake.gt(value)).slice(0, 2).map(String), maxStake.toFixed()])]
    : presets.map(String);
  const selectedProfit = market ? eventProfitBps(market, direction) : undefined;
  const gain = stakeValue && selectedProfit
    ? stakeValue.times(selectedProfit).div(10000).toDecimalPlaces(6, Decimal.ROUND_DOWN) : undefined;
  const totalLimit = hasActiveSymbol ? markets?.maxOpenBySymbol?.[symbol] ?? markets?.maxOpen : undefined;
  const symbolPositions = openPositions?.filter(order => order.symbol === symbol);
  const pendingByMarket = Object.entries(balances?.pendingByMarket ?? {});
  const pendingTotal = verified ? Math.max(balances?.pending ?? 0, queuedOrders.length) : 0;
  const queuedForSymbol = queuedOrders.filter(order => order.symbol === symbol);
  const pendingForSymbol = Math.max(queuedForSymbol.length,
    pendingByMarket.filter(([key]) => key.startsWith(symbol + ':')).reduce((sum, [, count]) => sum + count, 0));
  const totalOpen = markets?.maxOpenBySymbol
    ? symbolPositions && symbolPositions.length + pendingForSymbol
    : balances && balances.open + pendingTotal;
  const durationOpen = market && symbolPositions?.filter(order =>
    Date.parse(order.expiresAt) - Date.parse(order.acceptedAt) === market.seconds * 1000).length;
  const durationPending = market ? Math.max(balances?.pendingByMarket?.[symbol + ':' + market.seconds] ?? 0,
    queuedForSymbol.filter(order => order.seconds === market.seconds).length) : 0;
  const walletSlots = balances?.riskMaxOpen !== undefined
    ? balances.riskMaxOpen - balances.open - pendingTotal : Infinity;
  const durationSlots = market?.maxOpen !== undefined && durationOpen !== undefined ? market.maxOpen - durationOpen - durationPending : Infinity;
  const slots = totalLimit !== undefined && totalOpen !== undefined
    ? Math.max(0, Math.min(totalLimit - totalOpen, durationSlots, walletSlots)) : undefined;
  const blocked = !verified || busy || retry;
  const acceptsOrders = Boolean(markets?.enabled && market?.enabled && (!cash || markets.cashReady));
  const stakeFitsBalance = Boolean(balances && stakeValue?.lte(balances.event));
  const orderPaused = balances?.orderPaused === true;
  const canPlace = !blocked && !orderPaused && Boolean(acceptsOrders && validStake && slots && stakeFitsBalance);
  const maximum = balances && maxStake ? Decimal.min(balances.event, maxStake) : undefined;
  const canUseMaximum = maximum && minStake && maximum.gte(minStake);
  const needsFunding = Boolean(!retry && !orderPaused && acceptsOrders && slots !== 0 && maximum &&
    (!canUseMaximum || (validStake && !stakeFitsBalance)));
  let confirmLabel = direction === 'up' ? '确认买涨' : '确认买跌';
  if (!canPlace && !blocked) {
    if (orderPaused) confirmLabel = '风控暂停开单';
    else if (!markets || !balances || (acceptsOrders && slots === undefined)) confirmLabel = readError ? '下单信息暂不可用' : '正在读取下单信息';
    else if (cash && !markets.cashReady) confirmLabel = '资金对账中';
    else if (!acceptsOrders) confirmLabel = '暂停接单';
    else if (slots === 0) confirmLabel = balances?.riskMaxOpen ? '等待现有订单结算' : '已达持仓上限';
    else if (!validStake) confirmLabel = stake ? '本金须符合单笔限额' : '输入本金后下单';
  }

  function selectMarket(next: EventSymbol) {
    setSymbol(next);
    setChartOrder(undefined);
  }

  function requestWalletAccess() {
    if (owner) {
      if (!checkingSession) void verify();
    } else onConnect();
  }

  function placeOrder() {
    if (!verified) { requestWalletAccess(); return; }
    if (retry) { retryAction(); return; }
    if (markets && market && canPlace) start('/orders', {
      symbol, seconds: market.seconds, direction, amount: stake, revision: markets.revision,
      quoteId: quote?.id, maxDeviationBps: maxOrderDeviationBps,
    });
  }

  function selectMobileView(next: 'quote' | 'history') {
    if (mobileView === next) return;
    setMobileView(next);
    window.scrollTo(0, 0);
  }

  function locateOrder(order: EventOrder) {
    selectMarket(order.symbol);
    setChartOrder(order);
    if (mobile) { selectMobileView('quote'); return; }
    document.getElementById('event-contract-chart')?.scrollIntoView?.({ block: 'nearest' });
  }

  const marketPicker = selectedAsset ? <EventMarketPicker selected={selectedAsset} assets={assets} ranges={rateRanges}
    quotes={markets?.quotes} onSelect={selectMarket} /> : <span className="muted">暂无开放标的</span>;
  const oraclePrice = <dl className="market-metric">
    <dt><span>预言机价格</span>{marketError ? <small title={marketError}>行情不可用</small>
      : quote && !fresh && <small>行情延迟</small>}</dt>
    <dd title={displayedPrice}>{displayedPrice}</dd>
  </dl>;
  const directionControl = <Segmented<'up' | 'down'> block size="middle" className="trade-switch side-toggle" aria-label="猜测方向"
    options={(['up', 'down'] as const).map(value => {
      const Icon = value === 'up' ? ArrowUpRight : ArrowDownRight;
      return { value, label: <span className="event-side-option"><Icon size={16} aria-hidden />
        <strong>{value === 'up' ? '买涨' : '买跌'}</strong>
        {market && <small>{eventRateText(eventProfitBps(market, value))}</small>}
      </span> };
    })} value={direction} onChange={setDirection} />;
  const confirmOrder = needsFunding ? <Button block className="events-funding-entry" icon={<Wallet size={15} />} loading={busy}
    onClick={() => { setTransferDirection('to_event'); setFundingOpen(true); }}>
    {cash ? '补充事件资金' : '补充模拟资金'}
  </Button> : <Button htmlType="submit" block type="primary" className={'action-primary submit' + (verified && direction === 'up' ? ' submit-buy' : '')}
    icon={!verified && <Wallet size={15} />} disabled={checkingSession || verified && !retry && !canPlace} loading={signing || busy}>
    {!owner ? '连接钱包' : checkingSession ? '正在检查钱包会话' : !verified ? '签名验证钱包' : busy && pending.current?.path === '/orders' ? '提交中' : retry ? '重试同一请求' : confirmLabel}
  </Button>;

  const streak = <EventStreakCount wins={wins} />;
  const celebration = milestone && <EventStreakAnimation key={milestone.settlementId} milestone={milestone} />;
  const chart = <EventChart namespace={namespace} symbol={symbol} enabled={Boolean(markets)} unavailable={Boolean(markets && !hasActiveSymbol)} active={!mobile || mobileView === 'quote'}
    positions={openPositions ?? noPositions} now={now}
    streak={!mobile && streak} celebration={!mobile && celebration}
    marker={focusedOrder?.symbol === symbol ? focusedOrder : undefined} onClearMarker={() => setChartOrder(undefined)} />;
  const orderForm = <section className={mobile ? 'phone-event-order' : 'panel order-panel'} aria-label="事件合约下单">
    <div className={mobile ? 'phone-event-tools' : 'panel-head'}>
      {mobile ? <span>下单</span> : <div className="ticket-heading"><h2><Timer size={17} aria-hidden />下单</h2></div>}
      <div className="events-ticket-actions">
        {!mobile && hasActiveSymbol && <span className="ticket-account-mode">{symbol}/USD</span>}
        <Button type="text" size="small" icon={<Settings2 size={14} />} disabled={!markets || !parameterAsset}
          onClick={() => setParameterSymbol(symbol)}>交易参数</Button>
      </div>
    </div>
    <ConfigProvider theme={direction === 'down' ? sellTheme : buyTheme}>
      <form className="ticket" data-side={direction === 'down' ? 'sell' : 'buy'} onSubmit={event => {
        event.preventDefault();
        placeOrder();
      }}>
        {mobile && directionControl}
        {market && <div className="events-ticket-section">
          <span className="events-field-label">结算期限</span>
          <div className="events-periods" role="radiogroup" aria-label="结算期限">
            {available.map(row => <label key={row.seconds} className="events-period">
              <input className="sr-only" type="radio" name={periodGroup} checked={market.seconds === row.seconds}
                onChange={() => setSeconds(row.seconds)} />
              <span>{row.seconds / 60}{mobile ? '分' : ' 分钟'}</span>
            </label>)}
          </div>
        </div>}
        {!mobile && directionControl}
        <div className="events-ticket-section">
          <dl className="ticket-balances">
            <div><dt>{cash ? '事件可用余额' : '模拟可用余额'}</dt><dd className={needsFunding ? 'events-balance-low' : undefined}>
              {assetText(balances?.event)} <small>USDC</small>
            </dd></div>
            <div><dt>单笔金额</dt><dd>{minStake && maxStake ? (minStake.eq(maxStake) ? assetText(maxStake.toFixed()) : assetText(minStake.toFixed()) + '–' + assetText(maxStake.toFixed())) : '—'} <small>USDC</small></dd></div>
          </dl>
          <Input className="field" aria-label="下注本金" prefix="本金" suffix="USDC"
            inputMode="decimal" autoComplete="off" placeholder="输入金额" value={stake} onChange={e => setStake(e.target.value)}
            onPressEnter={mobile ? event => { event.preventDefault(); event.currentTarget.blur(); } : undefined} />
          <div className="events-presets" data-limited={Boolean(balances?.riskMaxAmount)} role="group" aria-label="快捷金额">
            {amountsForWallet.map(value => <Button key={value} aria-pressed={stake === value}
              disabled={!minStake || !maxStake || minStake.gt(value) || maxStake.lt(value)}
              onClick={() => setStake(value)}>{value}</Button>)}
            <Button disabled={!canUseMaximum} onClick={() => { if (maximum) setStake(maximum.toFixed()); }}>最大</Button>
          </div>
        </div>
        {(orderPaused || markets && !acceptsOrders) && <p className="events-ticket-note events-ticket-warning">
          <CircleAlert size={15} aria-hidden />
          <span>{orderPaused ? '该钱包已暂停开新单，已有订单继续结算。' : '该合约暂停接单，已有订单继续结算。'}</span>
        </p>}
        {!orderPaused && (balances?.riskMaxAmount || balances?.riskMaxOpen) && <p className="events-ticket-note events-ticket-warning">
          <CircleAlert size={15} aria-hidden />
          <span>钱包限额{balances.riskMaxAmount && ' · 单笔最多 ' + balances.riskMaxAmount + ' USDC'}
            {balances.riskMaxOpen && ' · 同时最多 ' + balances.riskMaxOpen + ' 单'}
            {balances.riskExpiresAt && ' · ' + new Date(balances.riskExpiresAt).toLocaleString('zh-CN') + ' 起重新计算额度'}</span>
        </p>}
        {!mobile && confirmOrder}
        <dl className="ticket-summary" aria-label="订单预览">
          <div className="events-preview-rate"><dt>净赔付率</dt><dd>{selectedProfit === undefined ? '—' : eventRateText(selectedProfit)}</dd></div>
          <div><dt>猜对到账</dt><dd className={gain && stakeValue?.gt(0) ? 'positive' : undefined}>
            {gain && stakeValue?.gt(0) ? assetText(stakeValue.plus(gain).toFixed()) : '—'}
          </dd></div>
          <div><dt>猜错损失</dt><dd className={stakeValue?.gt(0) ? 'negative' : undefined}>
            {stakeValue?.gt(0) ? assetText(stakeValue.toFixed()) : '—'}
          </dd></div>
        </dl>
        {mobile && confirmOrder}
        {pendingTotal > 0 && <p className="events-ticket-note" role="status">已提交，{pendingTotal} 笔订单待成交</p>}
        <p className="events-ticket-note">系统接单后至少等待 1 秒，再按有效预言机价成交。价格偏差上限 {(maxOrderDeviationBps / 100).toFixed(2)}%。到期后至少等 1 秒确认结算，同价退回本金。</p>
      </form>
    </ConfigProvider>
  </section>;
  const funds = <section className="panel equity-panel events-equity" aria-label={fundingLabel}>
    <div className="panel-head"><h2><Wallet size={17} aria-hidden />{fundingLabel}</h2></div>
    <div className="event-equity-summary">
      <dl className="event-equity-available">
        <dt>事件可用余额</dt><dd>{assetText(balances?.event)} <small>USDC</small></dd>
      </dl>
      <dl className="equity-details">
        <div><dt>平台资金</dt><dd>{assetText(balances?.funding)} USDC</dd></div>
        <div><dt>冻结本金</dt><dd>{assetText(balances?.frozen)} USDC</dd></div>
      </dl>
    </div>
    <div className="equity-actions">
      <Button className="equity-deposit" loading={signing} type={verified && !balances?.credited ? 'primary' : 'default'}
        onClick={() => verified ? setFundingOpen(true) : requestWalletAccess()}>
        {verified ? (cash || balances?.credited ? '资金管理' : '模拟充值与划转') : owner ? '签名验证钱包' : '连接钱包管理资金'}
      </Button>
    </div>
    <div className="equity-overview">
      <h3>订单额度</h3>
      <dl className="equity-details">
        <div><dt>{hasActiveSymbol && markets?.maxOpenBySymbol ? symbol + ' 总持仓上限' : '每用户总持仓上限'}</dt>
          <dd>{totalLimit === undefined ? '—' : totalLimit + ' 笔'}</dd></div>
        {market?.maxOpen !== undefined && <div><dt>{market.seconds / 60} 分钟持仓上限</dt><dd>{market.maxOpen} 笔</dd></div>}
        <div><dt>剩余名额</dt><dd>{slots === undefined ? '—' : slots + ' 笔'}</dd></div>
      </dl>
    </div>
  </section>;
  const history = <EventHistory view={view} items={items} cursor={cursor} now={now} openCount={openPositions?.length}
    quotes={markets?.quotes} selectedOrderId={focusedOrder?.id}
    connected={Boolean(owner)} verified={verified} signing={signing} error={view === 'open' ? accountError : historyError}
    onAccess={requestWalletAccess} onNavigate={navigate} onLocate={locateOrder} />;

  return <main className={mobile ? 'phone-screen phone-events events-shell' : 'terminal events-shell'}>
    {notificationHolder}
    {switchNamespace && <div className="events-funds-mode">
      <Segmented<EventNamespace> size="small" aria-label="事件合约资金模式"
        options={[{ label: '模拟', value: 'events' }, { label: mode === 'testnet' ? '托管测试' : '实盘', value: 'real-events' }]}
        value={namespace} onChange={switchNamespace} />
    </div>}
    {mobile ? <>
      <header className="phone-market-header">
        <div className="phone-event-symbol">
          {marketPicker}
          <span className="events-mode-tag" title={unitLabel}>{cash ? cashLabel : '模拟'}</span>
        </div>
        {oraclePrice}
      </header>
      <MobileViewTabs label="事件合约视图"
        views={mobileViews.map(tab => tab.value === 'history' && openPositions !== undefined ? {
          ...tab, label: tab.label + ' ' + openPositions.length,
        } : tab)} active={mobileView} onSelect={selectMobileView} />
      {wins >= 3 && <div className="phone-event-streak">{streak}</div>}
      <div className="phone-event-view">
        <div id="phone-event-quote" hidden={mobileView !== 'quote'}>
          {chart}
          {orderForm}
          <details className="phone-event-funds"><summary>{fundingLabel}与订单额度</summary>{funds}</details>
        </div>
        <div id="phone-event-history" hidden={mobileView !== 'history'}>{mobileView === 'history' && history}</div>
        {celebration}
      </div>
    </> : <>
      <div className="panel events-market-overview">
        {assets.length > 0 && <EventMarketStrip assets={assets} ranges={rateRanges} selected={symbol} onSelect={selectMarket} />}
        <section className="events-heading" aria-label="事件合约行情">
          {marketPicker}
          {oraclePrice}
          <div className="events-market-meta">
            <dl className="events-heading-rates" aria-label={market ? market.seconds / 60 + ' 分钟净赔付率' : '净赔付率'}>
              <div><dt>买涨</dt><dd>{market ? eventRateText(eventProfitBps(market, 'up')) : '—'}</dd></div>
              <div><dt>买跌</dt><dd>{market ? eventRateText(eventProfitBps(market, 'down')) : '—'}</dd></div>
            </dl>
            <span className="events-mode-tag" title={unitLabel}>{cash ? cashLabel : '模拟'}<span className="events-mode-unit">USDC</span></span>
          </div>
          <Button type="primary" className="events-quick-order" aria-controls="event-order-rail"
            onClick={() => revealTradingSection('event-order-rail')}>下单</Button>
        </section>
      </div>
      <div className="workspace events-grid" ref={workspace}>
        {chart}
        <aside id="event-order-rail" className="order-rail events-rail" tabIndex={-1} aria-label="事件下单与账户资金">
          {orderForm}
          {funds}
        </aside>
        {history}
      </div>
    </>}
    {parameterSymbol && markets && parameterAsset && <Modal title="交易参数" open centered footer={null} width={560}
      className="events-modal events-parameters-modal" onCancel={() => setParameterSymbol(undefined)}>
      <div className="events-parameters">
        <div className="events-parameters-overview">
          <div className="events-parameters-market">
            <span>币种</span>
            <Select<EventSymbol> aria-label="交易参数币种" size="middle" virtual={false}
              value={parameterAsset.symbol} onChange={setParameterSymbol} options={assets.map(asset => ({
                value: asset.symbol,
                label: <span className="events-parameters-pair">
                  <EventAssetIcon symbol={asset.symbol} />
                  {eventAssetLabel(asset)}
                </span>,
              }))} />
          </div>
          <dl className="events-parameters-limit">
            <dt>{markets.maxOpenBySymbol ? '币种总持仓上限' : '每用户总持仓上限'}</dt>
            <dd>{markets.maxOpenBySymbol?.[parameterAsset.symbol] ?? markets.maxOpen ?? '—'} <small>笔</small></dd>
          </dl>
        </div>
        <Table<EventMarket> size="small" pagination={false} rowKey="seconds" tableLayout="fixed"
          dataSource={enabledMarkets.filter(row => row.symbol === parameterAsset.symbol).sort((a, b) => a.seconds - b.seconds)}
          columns={[
            { title: '期限', key: 'seconds', width: '24%', rowScope: 'row', render: (_, row) => row.seconds / 60 + ' 分钟' },
            { title: '最低金额', dataIndex: 'minAmount', width: '27%', align: 'right' },
            { title: '最高金额', dataIndex: 'maxAmount', width: '27%', align: 'right' },
            { title: '持仓上限', key: 'maxOpen', width: '22%', align: 'right', render: (_, row) => row.maxOpen ?? '—' },
          ]} />
      </div>
    </Modal>}
    {verified && fundingOpen && <Modal title={fundingLabel} open centered width={440} className="events-modal events-funding-modal"
      onCancel={() => setFundingOpen(false)} footer={
        <Button type="primary" size="middle" block loading={busy && pending.current?.path === '/transfers'}
          disabled={blocked || !amounts.test(transferAmount) || Number(transferAmount) <= 0}
          onClick={() => start('/transfers', { direction: transferDirection, amount: transferAmount })}>确认划转</Button>
      }>
      <div className="events-funding-form">
        {retry && pending.current?.path !== '/orders' && <Button loading={busy} onClick={retryAction}>重试同一请求</Button>}
        <dl className="events-balances">
          <div><dt>平台资金账户</dt><dd>{assetText(account?.funding)} <small>USDC</small></dd></div>
          <div><dt>事件可用余额</dt><dd>{assetText(account?.event)} <small>USDC</small></dd></div>
        </dl>
        {cash && owner ? <EventCashFunding owner={owner} mode={mode} getProvider={getProvider} ready={!marketError && markets?.cashReady === true}
          onChange={() => setRevision(value => value + 1)} onVerify={() => setVerified(false)} /> :
        <Button className="events-funding-credit" size="middle" disabled={blocked || !account || account.credited}
          loading={busy && pending.current?.path === '/demo-credit'} icon={account?.credited ? <Check size={15} /> : <Plus size={15} />}
          onClick={() => start('/demo-credit', {})}>
          {account?.credited ? '模拟充值已领取' : '领取 10,000 模拟 USDC'}
        </Button>}
        <div className="events-funding-transfer">
          <div className="events-label">
            <span>划转方向</span>
            <Segmented block size="middle" className="trade-switch" aria-label="划转方向"
              value={transferDirection} onChange={setTransferDirection} options={[
                { label: '转入事件账户', value: 'to_event' }, { label: '划回资金账户', value: 'to_funding' },
              ]} />
          </div>
          <div className="events-label">
            <label htmlFor={transferAmountId}>划转金额</label>
            <Input id={transferAmountId} className="events-funding-amount" size="middle" value={transferAmount}
              onChange={e => setTransferAmount(e.target.value)} inputMode="decimal" placeholder="输入金额" suffix={unitLabel} />
          </div>
        </div>
      </div>
    </Modal>}

  </main>;
}
