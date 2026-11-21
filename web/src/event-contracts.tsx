import { useEffect, useRef, useState } from 'react';
import { Button, ConfigProvider, Drawer, Form, Input, Segmented, Tag, notification } from 'antd';
import Decimal from 'decimal.js';
import { Settings2, Wallet } from 'lucide-react';
import type { Address, LiveMode } from './types';
import type { FundingProvider } from './funding';
import { pollWhenVisible, priceText } from './market';
import { EventChart } from './event-chart';
import { EventHistory, type EventHistoryItems, type EventHistoryView } from './event-history';
import btcIcon from './coin-icons/btc.png';
import ethIcon from './coin-icons/eth.png';
import { buyTheme, sellTheme } from './ticket-theme';
import { matchesWalletSession, verifyWalletSession, walletSessionChange, walletSessionRequest } from './wallet-session';
import {
  EventRequestError, eventErrorText, eventProfitBps, eventRequest, fetchEventPositions, type EventAccount, type EventAction, type EventLedger,
  type EventMarkets, type EventOrder, type EventPage, type EventSymbol,
} from './event-contracts-api';
import './event-contracts.css';

const amounts = /^[0-9]{1,7}(\.[0-9]{1,6})?$/;
const assets = [{ symbol: 'BTC', name: 'Bitcoin', icon: btcIcon }, { symbol: 'ETH', name: 'Ethereum', icon: ethIcon }] as const;
const presets = [5, 10, 25, 50];
const noPositions: EventOrder[] = [];
const requestNotice = 'events-request';
const readNotice = 'events-read';
const walletNotice = 'events-wallet';

type Props = { mode: LiveMode; owner?: Address; getProvider: FundingProvider; onConnect: () => void };

function pendingKey(owner: Address) { return 'sprout:event-request:' + owner; }

function restoreAction(owner?: Address): EventAction | undefined {
  if (!owner) return;
  try {
    const raw = sessionStorage.getItem(pendingKey(owner));
    const action = raw ? JSON.parse(raw) as EventAction : undefined;
    if (action && ['/demo-credit', '/transfers', '/orders'].includes(action.path) &&
        typeof action.key === 'string' && action.body && typeof action.body === 'object') return action;
  } catch { /* Private browsing can disable storage. */ }
}

function saveAction(owner: Address, action?: EventAction) {
  try {
    if (action) sessionStorage.setItem(pendingKey(owner), JSON.stringify(action));
    else sessionStorage.removeItem(pendingKey(owner));
  } catch { /* The current page retains the request. */ }
}

function walletNeedsVerification(error: unknown) {
  return error instanceof EventRequestError && (error.status === 401 || error.code === 'event_wallet_changed');
}

export default function EventContracts({ mode, owner, getProvider, onConnect }: Props) {
  const [notify, notificationHolder] = notification.useNotification({ placement: 'topRight', top: 66, duration: 5, maxCount: 3 });
  const [markets, setMarkets] = useState<EventMarkets>();
  const [marketError, setMarketError] = useState<string>();
  const [clockOffset, setClockOffset] = useState(0);
  const [clock, setClock] = useState(Date.now);
  const [symbol, setSymbol] = useState<EventSymbol>('BTC');
  const [seconds, setSeconds] = useState(300);
  const [direction, setDirection] = useState<'up' | 'down'>('up');
  const [stake, setStake] = useState('');
  const [transferAmount, setTransferAmount] = useState('');
  const [transferDirection, setTransferDirection] = useState<'to_event' | 'to_funding'>('to_event');
  const [fundingOpen, setFundingOpen] = useState(false);
  const [chartOrder, setChartOrder] = useState<EventOrder>();
  const [verified, setVerified] = useState(false);
  const [signing, setSigning] = useState(false);
  const [account, setAccount] = useState<EventAccount>();
  const [positions, setPositions] = useState<EventOrder[]>();
  const [view, setView] = useState<EventHistoryView>('open');
  const [cursor, setCursor] = useState('');
  const [historyItems, setHistoryItems] = useState<EventHistoryItems>();
  const [accountError, setAccountError] = useState<string>();
  const [historyError, setHistoryError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const pending = useRef(restoreAction(owner));
  const [retry, setRetry] = useState(Boolean(pending.current));
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const tick = window.setInterval(() => setClock(Date.now()), 500);
    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => pollWhenVisible(async signal => {
    const start = Date.now();
    try {
      const data = await eventRequest<EventMarkets>('/markets', { signal });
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
  }), [revision]);

  useEffect(() => {
    if (!owner) return;
    const address = owner;
    let controller: AbortController | undefined;
    function check() {
      controller?.abort();
      const active = new AbortController();
      controller = active;
      void walletSessionRequest('/v1/session', active.signal).then(async response => {
        const valid = response.ok && matchesWalletSession(await response.json(), mode, address);
        if (!active.signal.aborted) setVerified(valid);
      }).catch(() => { if (!active.signal.aborted) setVerified(false); });
    }
    check();
    window.addEventListener(walletSessionChange, check);
    return () => {
      controller?.abort();
      window.removeEventListener(walletSessionChange, check);
    };
  }, [mode, owner]);

  useEffect(() => {
    if (!verified || !owner) return;
    return pollWhenVisible(async signal => {
      try {
        const [wallet, orders] = await Promise.all([
          eventRequest<EventAccount>('/account', { signal, owner }), fetchEventPositions(owner, signal),
        ]);
        if (!signal.aborted) {
          setAccount(wallet);
          setPositions(orders);
          setAccountError(undefined);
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
  }, [owner, verified, revision]);

  useEffect(() => {
    if (!verified || !owner || view === 'open') return;
    return pollWhenVisible(async signal => {
      try {
        const params = new URLSearchParams(cursor ? { cursor } : {});
        if (view === 'closed') params.set('status', 'closed');
        const query = '?' + params.toString();
        const history: EventHistoryItems = view === 'ledger'
          ? { kind: 'ledger', data: await eventRequest<EventPage<EventLedger>>('/ledger' + query, { signal, owner }) }
          : { kind: 'orders', data: await eventRequest<EventPage<EventOrder>>('/orders' + query, { signal, owner }) };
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
  }, [owner, verified, view, cursor, revision]);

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
      await verifyWalletSession(mode, address, mode === 'mainnet' ? 42161 : 421614, async expected => {
        const provider = getProvider(address);
        if (!provider || (expected && expected !== provider)) throw new Error('钱包连接已变化，请重新验证。');
        const found = await provider.request({ method: 'eth_accounts' });
        if (found[0]?.toLowerCase() !== address.toLowerCase() || getProvider(address) !== provider) {
          throw new Error('钱包地址已变化，请重新验证。');
        }
        return provider;
      });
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
    saveAction(owner, action);
    try {
      const result = await eventRequest<{ journalId: string; orderId?: string }>(action.path, { owner, action });
      saveAction(owner);
      pending.current = undefined;
      setRetry(false);
      if (result.orderId) {
        setView('open');
        setCursor('');
        setChartOrder(undefined);
      }
      notify.success({
        key: requestNotice, className: 'event-toast', role: 'status',
        title: result.orderId ? '订单 #' + result.orderId + ' 已受理' : action.path === '/demo-credit' ? '模拟充值已完成' : '划转已完成',
      });
    } catch (error) {
      const auth = walletNeedsVerification(error);
      const unknown = !(error instanceof EventRequestError) || error.status >= 500 || auth;
      if (auth) setVerified(false);
      if (!unknown) {
        saveAction(owner);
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
  const market = markets?.markets.find(item => item.symbol === symbol && item.seconds === seconds);
  const quote = markets?.quotes[symbol];
  const fresh = quote && now - Date.parse(quote.observedAt) <= 5000;
  const stakeValue = amounts.test(stake) ? new Decimal(stake) : undefined;
  const validStake = market && stakeValue && stakeValue.gte(market.minAmount) && stakeValue.lte(market.maxAmount);
  const selectedProfit = market ? eventProfitBps(market, direction) : undefined;
  const gain = stakeValue && selectedProfit
    ? stakeValue.times(selectedProfit).div(10000).toDecimalPlaces(6, Decimal.ROUND_DOWN) : undefined;
  const slots = markets && balances ? Math.max(0, markets.maxOpen - balances.open) : undefined;
  const blocked = !verified || busy || retry;
  const canPlace = !blocked && Boolean(markets?.enabled && market?.enabled && validStake && slots &&
    account && stakeValue?.lte(account.event));
  const maximum = balances && market ? Decimal.min(balances.event, market.maxAmount) : undefined;
  const canUseMaximum = maximum && market && maximum.gte(market.minAmount);

  function selectMarket(next: EventSymbol) {
    setSymbol(next);
    setChartOrder(undefined);
    if (markets?.markets.some(row => row.symbol === next && row.seconds === seconds && row.enabled)) return;
    const available = markets?.markets.filter(row => row.symbol === next && row.enabled);
    const first = available?.find(row => row.seconds === 300) ?? available?.[0];
    if (first) setSeconds(first.seconds);
  }

  function requestWalletAccess() {
    if (owner) void verify();
    else onConnect();
  }

  function placeOrder() {
    if (!verified) { requestWalletAccess(); return; }
    if (retry) { retryAction(); return; }
    if (markets && canPlace) start('/orders', { symbol, seconds, direction, amount: stake, revision: markets.revision });
  }

  function locateOrder(order: EventOrder) {
    selectMarket(order.symbol);
    setChartOrder(order);
    document.getElementById('event-contract-chart')?.scrollIntoView?.({ block: 'nearest' });
  }

  return <main className="terminal events-shell">
    {notificationHolder}
    <section className="panel market-strip events-heading" aria-label="事件合约行情">
      <div className="events-markets" role="group" aria-label="币种">
        {assets.map(asset => <Button className="market-trigger" type="text" key={asset.symbol} aria-pressed={asset.symbol === symbol}
          onClick={() => selectMarket(asset.symbol)}>
          <span className="token" data-coin={asset.symbol.toLowerCase()}><img src={asset.icon} alt="" /></span>
          <span className="market-name"><strong>{asset.symbol}/USD</strong><small>{asset.name}</small></span>
        </Button>)}
      </div>
      <dl className="market-metric">
        <dt>预言机价格</dt><dd>{priceText(quote?.price)} {marketError ? <small title={marketError}>行情不可用</small>
          : quote && !fresh && <small>行情延迟</small>}</dd>
      </dl>
      <Tag color="green">模拟 USDC · 不可兑换</Tag>
    </section>
    <div className="workspace events-grid">
      <EventChart symbol={symbol} enabled={Boolean(markets)} positions={openPositions ?? noPositions} now={now}
        marker={focusedOrder?.symbol === symbol ? focusedOrder : undefined} onClearMarker={() => setChartOrder(undefined)} />
      <aside className="order-rail events-rail" aria-label="事件下单与账户资金">
        <section className="panel order-panel" aria-label="事件合约下单">
          <div className="panel-head">
            <div className="ticket-heading"><h2><Settings2 size={15} /> 下单</h2></div>
            <span className="ticket-account-mode">{symbol}/USD</span>
          </div>
          <ConfigProvider theme={direction === 'down' ? sellTheme : buyTheme}>
            <Form className="ticket" data-side={direction === 'down' ? 'sell' : 'buy'} onFinish={placeOrder}>
              <Segmented block className="trade-switch order-types" aria-label="结算期限" options={[60, 180, 300, 600].map(value => ({
                value, label: value / 60 + ' 分钟',
                disabled: !!markets && !markets.markets.some(row => row.symbol === symbol && row.seconds === value && row.enabled),
              }))} value={seconds} onChange={setSeconds} />
              <Segmented<'up' | 'down'> block size="middle" className="trade-switch side-toggle" aria-label="猜测方向"
                options={[
                  { value: 'up', label: '买涨' + (market ? ' / ' + eventProfitBps(market, 'up') / 100 + '%' : '') },
                  { value: 'down', label: '买跌' + (market ? ' / ' + eventProfitBps(market, 'down') / 100 + '%' : '') },
                ]} value={direction} onChange={setDirection} />
              <dl className="ticket-balances">
                <div><dt>模拟可用余额</dt><dd>{balances?.event ?? '—'} <small>USDC</small></dd></div>
                <div><dt>单笔金额</dt><dd>{market ? market.minAmount + '–' + market.maxAmount : '—'} <small>USDC</small></dd></div>
              </dl>
              {markets && (!markets.enabled || !market?.enabled) && <p className="events-ticket-note">该合约暂停接单，已有订单继续结算。</p>}
              <Input className="field" aria-label="下注本金" prefix="本金" suffix="USDC"
                inputMode="decimal" autoComplete="off" placeholder="输入金额" value={stake} onChange={e => setStake(e.target.value)} />
              <div className="events-presets" role="group" aria-label="快捷金额">
                {presets.map(value => <Button key={value}
                  disabled={!market || value < Number(market.minAmount) || value > Number(market.maxAmount)}
                  onClick={() => setStake(String(value))}>{value}</Button>)}
                <Button disabled={!canUseMaximum} onClick={() => { if (maximum) setStake(maximum.toFixed()); }}>最大</Button>
              </div>
              <Button htmlType="submit" block type="primary" className={'action-primary submit' + (verified && direction === 'up' ? ' submit-buy' : '')}
                icon={!verified && <Wallet size={15} />} disabled={verified && !retry && !canPlace} loading={signing || busy}>
                {!owner ? '连接钱包' : !verified ? '签名验证钱包' : retry ? '重试同一请求' : '确认' + (direction === 'up' ? '买涨' : '买跌')}
              </Button>
              <dl className="ticket-summary" aria-label="订单预览">
                <div><dt>净赔付率</dt><dd>{selectedProfit === undefined ? '—' : selectedProfit / 100 + '%'}</dd></div>
                <div><dt>猜对到账</dt><dd>{gain && stakeValue?.gt(0) ? stakeValue.plus(gain).toFixed() : '—'}</dd></div>
                <div><dt>猜错损失</dt><dd>{stakeValue?.gt(0) ? stakeValue.toFixed() : '—'}</dd></div>
              </dl>
              <p className="events-ticket-note">按受理时的最新预言机价开仓，到期同价退回本金。</p>
            </Form>
          </ConfigProvider>
        </section>
        <section className="panel equity-panel events-equity" aria-label="模拟资金">
          <div className="panel-head"><h2><Wallet size={15} /> 模拟资金</h2></div>
          <dl className="equity-details">
            <div><dt>平台资金</dt><dd>{balances?.funding ?? '—'} USDC</dd></div>
            <div><dt>事件可用</dt><dd>{balances?.event ?? '—'} USDC</dd></div>
            <div><dt>冻结本金</dt><dd>{balances?.frozen ?? '—'} USDC</dd></div>
          </dl>
          <div className="equity-actions">
            <Button className="equity-deposit" loading={signing} type={verified && !balances?.credited ? 'primary' : 'default'}
              onClick={() => verified ? setFundingOpen(true) : requestWalletAccess()}>
              {verified ? balances?.credited ? '资金管理' : '模拟充值与划转' : owner ? '签名验证钱包' : '连接钱包管理资金'}
            </Button>
          </div>
          <div className="equity-overview">
            <h3>订单额度</h3>
            <dl className="equity-details">
              <div><dt>未结算上限</dt><dd>{markets ? markets.maxOpen + ' 笔' : '—'}</dd></div>
              <div><dt>剩余名额</dt><dd>{slots === undefined ? '—' : slots + ' 笔'}</dd></div>
            </dl>
          </div>
        </section>
      </aside>
      <EventHistory view={view} items={items} cursor={cursor} now={now} openCount={openPositions?.length}
        quotes={markets?.quotes} selectedOrderId={focusedOrder?.id}
        connected={Boolean(owner)} verified={verified} signing={signing} error={view === 'open' ? accountError : historyError}
        onAccess={requestWalletAccess} onNavigate={navigate} onLocate={locateOrder} />
    </div>
    {verified && fundingOpen && <Drawer title="模拟资金" placement="bottom" open size="min(440px, 82vh)" onClose={() => setFundingOpen(false)}>
      <div className="events-funding-form">
        {retry && pending.current?.path !== '/orders' && <Button loading={busy} onClick={retryAction}>重试同一请求</Button>}
        <dl className="events-balances">
          <div><dt>平台资金账户</dt><dd>{account?.funding ?? '—'} USDC</dd></div>
          <div><dt>事件可用余额</dt><dd>{account?.event ?? '—'} USDC</dd></div>
        </dl>
        <Button disabled={blocked || !account || account.credited} onClick={() => start('/demo-credit', {})}>
          {account?.credited ? '模拟充值已领取' : '领取 10,000 模拟 USDC'}
        </Button>
        <div className="events-label">
          <span>划转方向</span>
          <Segmented aria-label="划转方向" value={transferDirection} onChange={setTransferDirection} options={[
            { label: '转入事件账户', value: 'to_event' }, { label: '划回资金账户', value: 'to_funding' },
          ]} />
        </div>
        <label className="events-label">划转金额<Input value={transferAmount} onChange={e => setTransferAmount(e.target.value)}
          inputMode="decimal" placeholder="输入金额" suffix="模拟 USDC" /></label>
        <Button type="primary" disabled={blocked || !amounts.test(transferAmount) || Number(transferAmount) <= 0}
          onClick={() => start('/transfers', { direction: transferDirection, amount: transferAmount })}>确认划转</Button>
      </div>
    </Drawer>}

  </main>;
}
