// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bar, LibrarySymbolInfo, ResolutionString } from '../public/charting_library/charting_library';
import { createEventChartFeed, eventTicker } from './event-chart-feed';
import EventContracts from './event-contracts';
import type { EventMarkets, EventOrder } from './event-contracts-api';

const owner = '0x1111111111111111111111111111111111111111';
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
    matches: false, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
  sessionStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

it('loads historical oracle candles at the replay cutoff without subscribing to live quotes', async () => {
  const cutoff = Date.parse('2026-01-01T04:17:00Z');
  const fetchBars = vi.fn(async (url: string) => {
    const query = new URL(url, 'http://test').searchParams;
    expect(query.get('symbol')).toBe('ETH');
    expect(query.get('interval')).toBe('900');
    expect(query.get('until')).toBe(new Date(cutoff).toISOString());
    return Response.json([{ time: '2026-01-01T04:15:00Z', open: '3000', high: '3001', low: '2999', close: '3001' }]);
  });
  vi.stubGlobal('fetch', fetchBars);
  const { datafeed, dispose } = createEventChartFeed(cutoff, vi.fn(), vi.fn());
  const resolution = '15' as ResolutionString;
  try {
    const info = await new Promise<LibrarySymbolInfo>((resolve, reject) => datafeed.resolveSymbol(eventTicker('ETH'), resolve, reject));
    expect(info.ticker).toBe('ETH/USDT');
    const legacy = await new Promise<LibrarySymbolInfo>((resolve, reject) => datafeed.resolveSymbol('ETH/USD', resolve, reject));
    expect(legacy.ticker).toBe(info.ticker);
    const from = cutoff / 1000 - 900;
    const to = cutoff / 1000 + 900;
    const bars = await new Promise<Bar[]>((resolve, reject) =>
      datafeed.getBars(info, resolution, { from, to, countBack: 2, firstDataRequest: true }, resolve, reject));
    expect(bars).toEqual([{ time: Date.parse('2026-01-01T04:15:00Z'), open: 3000, high: 3001, low: 2999, close: 3001 }]);
    const update = vi.fn();
    datafeed.subscribeBars(info, resolution, update, 'replay', vi.fn());
    expect(fetchBars).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

function button(text: string) {
  const result = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.includes(text));
  if (!result) throw new Error('Missing button ' + text);
  return result;
}

it.each([['mainnet', false], ['testnet', false], ['mainnet', true]] as const)(
  'shows the payout and retries a lost acknowledgement on %s (mobile %s)', async (mode, mobile) => {
  const now = new Date().toISOString();
  const markets: EventMarkets = {
    revision: 1, enabled: true, maxOpen: 3, source: 'fixture', serverTime: now,
    quotes: { BTC: { id: '4', price: '59990', observedAt: new Date(Date.parse(now) - 10000).toISOString() } },
    markets: [{ symbol: 'BTC', seconds: 300, profitBps: 8500, downProfitBps: 8000, minAmount: '1', maxAmount: '100', enabled: true }],
  };
  const attempts: { key: string | null; body: unknown }[] = [];
  const order: EventOrder = {
    id: '17', symbol: 'BTC', direction: 'up', revision: 1, stake: '100', profit: '85',
    profitBps: 8500, entryPrice: '60000', entryObservedAt: now, acceptedAt: now,
    expiresAt: new Date(Date.parse(now) + 300000).toISOString(), outcome: 'open',
  };
  let applied = false;
  vi.stubGlobal('fetch', vi.fn(async (input: string, options?: RequestInit) => {
    if (input === '/v1/session') return Response.json({ mode, address: owner });
    if (input === '/v1/events/markets') return Response.json(markets);
    if (input.startsWith('/v1/events/chart?')) return Response.json([]);
    if (input === '/v1/events/account') return Response.json({
      funding: '9900', event: applied ? '0' : '100', frozen: applied ? '100' : '0', credited: true, open: applied ? 1 : 0,
    });
    if (input === '/v1/events/orders?status=open') return Response.json({ items: applied ? [order] : [] });
    if (input === '/v1/events/orders?status=closed') return Response.json({ items: [{
      ...order, id: '16', outcome: 'win', payout: '185', closePrice: '60100', closeObservedAt: now, settledAt: now,
    }] });
    if (input.startsWith('/v1/events/ledger?')) return Response.json({
      items: [{ id: '22', kind: 'order', orderId: '17', createdAt: now, postings: [{ from: 'event', to: 'frozen', amount: '100' }] }],
    });
    if (input === '/v1/events/orders' && options?.method === 'POST') {
      const headers = new Headers(options.headers);
      expect(headers.get('X-Sprout-Wallet')).toBe(owner);
      attempts.push({ key: headers.get('Idempotency-Key'), body: JSON.parse(String(options.body)) });
      if (attempts.length === 1) {
        applied = true;
        throw new Error('Responded after the connection was lost');
      }
      return Response.json({ orderId: '17', journalId: '22' });
    }
    return Response.json({ items: [] });
  }));

  vi.stubGlobal('scrollTo', vi.fn());
  await act(async () => root.render(<EventContracts mobile={mobile} mode={mode} owner={owner} getProvider={() => undefined} onConnect={() => {}} />));
  const field = host.querySelector<HTMLInputElement>('section[aria-label="事件合约下单"] input[placeholder="输入金额"]');
  expect(field).toBeTruthy();
  expect(host.querySelector('[aria-label="切换事件合约，当前 BTC/USDT"]')).toBeTruthy();
  expect(host.textContent).not.toContain('系统接单后至少等待');
  const chart = host.querySelector('[aria-label="BTC 事件行情"]');
  expect(chart?.classList.contains('chart-panel')).toBe(true);
  expect(chart?.querySelector('.chart-host')).toBeTruthy();
  const quotePane = host.querySelector<HTMLElement>('#phone-event-quote');
  const mobileTab = (tab: 'quote' | 'history') => host.querySelector<HTMLButtonElement>('button[aria-controls="phone-event-' + tab + '"]')!;
  const historySection = () => host.querySelector('[aria-label="事件订单和资金流水"]');
  if (mobile) {
    expect(chart?.nextElementSibling?.classList.contains('phone-event-order')).toBe(true);
    expect(quotePane?.hidden).toBe(false);
    expect(historySection()).toBeNull();
    await act(async () => mobileTab('history').click());
    expect(quotePane?.hidden).toBe(true);
  } else {
    expect(chart?.nextElementSibling?.querySelector('.order-panel')).toBeTruthy();
    expect(chart?.nextElementSibling?.querySelector('[aria-label="模拟资金"]')).toBeTruthy();
  }
  expect(historySection()?.querySelector('.events-records-empty')?.textContent).toContain('暂无持仓');
  if (mobile) await act(async () => mobileTab('quote').click());
  const side = (name: string) => Array.from(host.querySelectorAll('.side-toggle label'))
    .find(label => label.textContent?.includes(name))?.querySelector('input')!;
  const payout = () => Array.from(host.querySelectorAll('.ticket-summary dt'))
    .find(label => label.textContent === '猜对到账')?.nextElementSibling?.textContent;
  await act(async () => {
    side('买跌').click();
    Array.from(host.querySelectorAll('button')).find(item => item.textContent?.trim() === '50')?.click();
  });
  expect(field?.value).toBe('50');
  expect(payout()).toBe('90');
  expect(attempts).toHaveLength(0);
  if (mobile) {
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => mobileTab('history').click());
    await act(async () => mobileTab('quote').click());
    expect(field?.value).toBe('50');
    expect(payout()).toBe('90');
  }
  await act(async () => side('买涨').click());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, '100');
    field?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(payout()).toBe('185');
  await act(async () => button('确认买涨').click());
  expect(document.body.querySelector('.event-toast')?.textContent).toContain('请求待确认');
  await act(async () => button('重试同一请求').click());
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0]?.body).toEqual({ symbol: 'BTC', seconds: 300, direction: 'up', amount: '100', revision: 1, quoteId: '4', maxDeviationBps: 10 });
  expect(document.body.querySelector('.event-toast')?.textContent).toContain('订单 #17 已成交');
  expect(host.querySelector('.events-shell > .ant-alert')).toBeNull();
  if (mobile) await act(async () => mobileTab('history').click());
  const position = historySection()?.querySelector('[aria-label="BTC/USDT 持仓 #17"]');
  expect(position?.textContent).toContain('85.00 USDC');
  expect(position?.textContent).toContain('60,000.00');
  expect(position?.textContent).toContain('行情延迟');
  expect(position?.querySelector('[title="17"]')?.textContent).toContain('#17');
  await act(async () => historySection()?.querySelector<HTMLButtonElement>('[aria-label="在图表上查看订单 #17"]')?.click());
  expect(chart?.querySelector('.events-chart-marker')?.textContent).toContain('订单 #17');
  if (mobile) {
    expect(quotePane?.hidden).toBe(false);
    await act(async () => mobileTab('history').click());
  }
  const history = historySection();
  expect(history?.querySelector('[data-selected="true"]')).toBeTruthy();
  const closed = Array.from(history?.querySelectorAll<HTMLElement>('[role=tab]') ?? []).find(tab => tab.textContent === '历史订单');
  await act(async () => closed?.click());
  const summary = history?.querySelector<HTMLElement>('.event-settlement-summary');
  expect(summary?.textContent).toContain('+85.00 USDC');
  await act(async () => summary?.click());
  const details = history?.querySelector('.event-settlement details[open]');
  expect(details?.textContent).toContain('结算到账185.00 USDC');
  expect(details?.textContent).toContain('到期报价时间');
  const ledger = Array.from(history?.querySelectorAll<HTMLElement>('[role=tab]') ?? []).find(tab => tab.textContent === '资金流水');
  expect(ledger).toBeTruthy();
  await act(async () => ledger?.click());
  expect(history?.querySelector('[aria-label="资金变动"]')?.textContent).toContain('事件可用 → 冻结本金');
});

it('uses the separate HyperCore namespace and never offers the simulation faucet in custody mode', async () => {
  const now = new Date().toISOString();
  const attempted: { key: string | null; body: unknown }[] = [];
  const endpoints: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, options?: RequestInit) => {
    endpoints.push(input);
    if (input === '/v1/session') return Response.json({ mode: 'testnet', address: owner });
    if (input === '/v1/real-events/markets') return Response.json({
      revision: 1, enabled: false, source: 'fixture', serverTime: now, quotes: {}, markets: [],
      cashNetwork: 'testnet', cashReady: true,
    });
    if (input === '/v1/real-events/account') return Response.json({
      funding: '0', event: '0', frozen: '0', credited: false, open: 0,
    });
    if (input === '/v1/real-events/cash/deposit' && options?.method === 'POST') {
      const headers = new Headers(options.headers);
      expect(headers.get('X-Sprout-Wallet')).toBe(owner);
      attempted.push({ key: headers.get('Idempotency-Key'), body: JSON.parse(String(options.body)) });
      if (attempted.length === 1) throw new Error('Lost response');
      return Response.json({
        id: '1', kind: 'deposit', amount: '5', state: 'pending', wallet: owner, createdAt: now,
        action: { type: 'sendAsset', hyperliquidChain: 'Testnet', destination: '0x2000000000000000000000000000000000000000',
          sourceDex: 'spot', destinationDex: 'spot', token: 'USDC:0x55555555555555555555555555555555',
          amount: '5', fromSubAccount: '', nonce: Date.parse(now) },
      });
    }
    return Response.json({ items: [] });
  }));

  await act(async () => root.render(<EventContracts mobile={false} mode="testnet" namespace="real-events" owner={owner}
    getProvider={() => undefined} onConnect={() => {}} />));
  expect(host.querySelector('[aria-label="测试资金"]')).toBeTruthy();
  await act(async () => button('资金管理').click());
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.textContent).not.toContain('领取 10,000');
  const field = dialog?.querySelector('[aria-label="充提金额"]');
  const dialogButton = (label: string) => Array.from(dialog?.querySelectorAll('button') ?? [])
    .find(item => item.textContent?.includes(label));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, '5');
    field?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => dialogButton('生成充值请求')?.click());
  await act(async () => dialogButton('重试同一笔请求')?.click());
  expect(attempted).toHaveLength(2);
  expect(attempted[0]?.key).toBeTruthy();
  expect(attempted[1]).toEqual(attempted[0]);
  expect(dialogButton('签名并转账')).toBeTruthy();
  expect(endpoints.some(path => path.startsWith('/v1/events/'))).toBe(false);
});

it('discards an expired deposit instruction before opening the wallet prompt', async () => {
  const now = new Date().toISOString();
  const getProvider = vi.fn(() => undefined);
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input === '/v1/session') return Response.json({ mode: 'testnet', address: owner });
    if (input === '/v1/real-events/markets') return Response.json({
      revision: 1, enabled: false, source: 'fixture', serverTime: now, quotes: {}, markets: [],
      cashNetwork: 'testnet', cashReady: true,
    });
    if (input === '/v1/real-events/account') return Response.json({
      funding: '0', event: '0', frozen: '0', credited: false, open: 0,
    });
    if (input === '/v1/real-events/cash?') return Response.json({ items: [{
      id: '1', kind: 'deposit', amount: '5', state: 'pending', wallet: owner,
      createdAt: new Date(Date.parse(now) - 16 * 60_000).toISOString(),
      action: { type: 'sendAsset', hyperliquidChain: 'Testnet', destination: '0x2000000000000000000000000000000000000000',
        sourceDex: 'spot', destinationDex: 'spot', token: 'USDC:0x55555555555555555555555555555555',
        amount: '5', fromSubAccount: '', nonce: Date.parse(now) - 16 * 60_000 },
    }] });
    return Response.json({ items: [] });
  }));

  await act(async () => root.render(<EventContracts mobile={false} mode="testnet" namespace="real-events" owner={owner}
    getProvider={getProvider} onConnect={() => {}} />));
  await act(async () => button('资金管理').click());
  const dialog = document.body.querySelector('[role="dialog"]');
  const dialogButton = (text: string) => Array.from(dialog?.querySelectorAll('button') ?? []).find(item => item.textContent?.includes(text));
  expect(dialogButton('查看请求')).toBeTruthy();
  await act(async () => dialogButton('查看请求')?.click());
  await act(async () => dialogButton('签名并转账')?.click());
  expect(getProvider).not.toHaveBeenCalled();
  expect(dialog?.textContent).toContain('充值签名时间已结束');
  expect(dialogButton('签名并转账')).toBeUndefined();
});

it('shows the first-tier cap and tracks a queued order until execution', async () => {
  const now = new Date().toISOString();
  const reads: string[] = [];
  let allowFill = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/v1/session') return Response.json({ mode: 'mainnet', address: owner });
    if (url === '/v1/events/markets') return Response.json({
      revision: 1, enabled: true, maxOpen: 4, source: 'fixture', serverTime: now,
      quotes: { BTC: { id: '4', price: '60000', observedAt: now } },
      markets: [{ symbol: 'BTC', seconds: 300, profitBps: 8500, minAmount: '3', maxAmount: '100', enabled: true }],
    });
    if (url === '/v1/events/account') return Response.json({
      funding: '0', event: '20', frozen: '0', credited: true, open: 0, riskMaxAmount: '2', riskMaxOpen: 1,
    });
    if (url === '/v1/events/orders' && options?.method === 'POST') {
      expect(JSON.parse(String(options.body))).toMatchObject({ amount: '2', quoteId: '4' });
      return Response.json({ status: 'pending', requestId: '9' });
    }
    if (url === '/v1/events/orders/requests/9') {
      reads.push(url);
      expect(new Headers(options?.headers).get('X-Sprout-Wallet')).toBe(owner);
      return Response.json(allowFill ? { status: 'filled', orderId: '17' } : { status: 'pending', requestId: '9' });
    }
    if (url.startsWith('/v1/events/chart?')) return Response.json([]);
    return Response.json({ items: [] });
  }));
  await act(async () => root.render(<EventContracts mobile mode="mainnet" owner={owner}
    getProvider={() => undefined} onConnect={() => {}} />));
  const orderForm = host.querySelector('[aria-label="事件合约下单"]');
  expect(orderForm?.textContent).toContain('单笔最多 2 USDC');
  expect(orderForm?.textContent).toContain('同时最多 1 单');
  const preset = orderForm?.querySelector<HTMLButtonElement>('.events-presets button');
  expect(preset?.textContent).toBe('2');
  await act(async () => preset?.click());
  await act(async () => button('确认买涨').click());
  expect(orderForm?.textContent).toContain('订单待成交');
  expect(button('等待现有订单结算').disabled).toBe(true);
  expect(document.body.querySelector('.event-toast')?.textContent ?? '').not.toContain('已成交');
  const readsBeforeFill = reads.length;
  allowFill = true;
  await act(async () => {
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(readsBeforeFill), { timeout: 1500 });
  });
  expect(document.body.querySelector('.event-toast')?.textContent).toContain('订单 #17 已成交');
});

it('posts immediately, releases the submit button on queue acknowledgement, and resumes queued orders after reload', async () => {
  vi.useFakeTimers();
  try {
    const clickedAt = Date.now();
    const posts: { key: string | null; time: number }[] = [];
    let acknowledge!: (response: Response) => void;
    let filled = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/v1/session') return Response.json({ mode: 'mainnet', address: owner });
      if (url === '/v1/events/markets') return Response.json({
        revision: 1, enabled: true, maxOpen: 3, source: 'fixture', serverTime: new Date().toISOString(),
        quotes: { BTC: { id: '4', price: '60000', observedAt: new Date().toISOString() } },
        markets: [{ symbol: 'BTC', seconds: 300, profitBps: 8500, minAmount: '1', maxAmount: '100', enabled: true }],
      });
      if (url === '/v1/events/account') return Response.json({ funding: '0', event: '100', frozen: '0', credited: true, open: 0 });
      if (url === '/v1/events/orders' && options?.method === 'POST') {
        posts.push({ key: new Headers(options.headers).get('Idempotency-Key'), time: Date.now() });
        if (posts.length === 1) return new Promise<Response>(resolve => { acknowledge = resolve; });
        return Response.json({ status: 'pending', requestId: '10' });
      }
      if (url.startsWith('/v1/events/orders/requests/')) {
        const id = url.split('/').at(-1);
        return Response.json(filled ? { status: 'filled', orderId: id === '9' ? '17' : '18' } : { status: 'pending', requestId: id });
      }
      if (url.startsWith('/v1/events/chart?')) return Response.json([]);
      return Response.json({ items: [] });
    }));
    const render = (key: string) => root.render(<EventContracts key={key} mode="mainnet" owner={owner}
      getProvider={() => undefined} onConnect={() => {}} />);
    const status = () => host.querySelector('[aria-label="事件合约下单"] [role="status"]')?.textContent;
    await act(async () => render('first'));
    await act(async () => host.querySelector<HTMLButtonElement>('.events-presets button')?.click());
    await act(async () => button('确认买涨').click());
    expect(posts.map(post => post.time)).toEqual([clickedAt]);
    expect(button('提交中').disabled).toBe(true);

    await act(async () => acknowledge(Response.json({ status: 'pending', requestId: '9' })));
    expect(status()).toContain('1 笔订单待成交');
    const nextOrder = button('确认买涨');
    expect(nextOrder.disabled).toBe(false);
    expect(nextOrder.classList.contains('ant-btn-loading')).toBe(false);
    await act(async () => nextOrder.click());
    expect(status()).toContain('2 笔订单待成交');
    expect(posts.map(post => post.time)).toEqual([clickedAt, clickedAt]);
    expect(new Set(posts.map(post => post.key)).size).toBe(2);

    await act(async () => render('reloaded'));
    expect(status()).toContain('2 笔订单待成交');
    expect(posts).toHaveLength(2);
    expect(document.body.querySelector('.event-toast')?.textContent ?? '').not.toContain('已成交');
    filled = true;
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(status()).toBeUndefined();
    const messages = document.body.querySelector('.ant-notification')?.textContent;
    expect(messages).toContain('订单 #17 已成交');
    expect(messages).toContain('订单 #18 已成交');
  } finally {
    vi.useRealTimers();
  }
});

it('plays each new win milestone in order and resumes the count after a reload', async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    let latest = '105';
    const seen: string[] = [];
    const winCounts = [3, 5, 10, 11, 12];
    const milestones = winCounts.map((wins, i) => ({ wins, symbol: 'BTC', settlementId: String(115 + i) }));
    const now = new Date().toISOString();
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/v1/session') return Response.json({ mode: 'mainnet', address: owner });
      if (url === '/v1/events/markets') return Response.json({
        revision: 1, enabled: true, source: 'fixture', serverTime: now, quotes: {},
        markets: [{ symbol: 'BTC', seconds: 300, enabled: true, minAmount: '1', maxAmount: '100', profitBps: 8500 }],
      });
      if (url === '/v1/events/account') return Response.json({
        funding: '0', event: '20', frozen: '0', credited: true, open: 0, settlementCursor: latest,
      });
      if (url.startsWith('/v1/events/settlements?')) {
        expect(new Headers(options?.headers).get('X-Sprout-Wallet')).toBe(owner);
        const cursor = new URL(url, 'https://sprout.test').searchParams.get('cursor')!;
        seen.push(cursor);
        return Response.json({
          cursor: latest, winStreak: latest === '105' ? 2 : 12,
          milestones: cursor === latest ? [] : milestones, more: false,
        });
      }
      if (url.startsWith('/v1/events/chart?')) return Response.json([]);
      return Response.json({ items: [] });
    }));
    const render = (key: string) => root.render(<EventContracts key={key} mobile mode="mainnet" owner={owner}
      getProvider={() => undefined} onConnect={() => {}} />);
    const animation = () => host.querySelector('.event-streak-animation');

    await act(async () => render('initial'));
    expect(seen).toEqual(['105']);
    expect(animation()).toBeNull();

    latest = '119';
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    const history = host.querySelector<HTMLButtonElement>('button[aria-controls="phone-event-history"]')!;
    const firstAnimation = animation();
    expect(firstAnimation).toBeTruthy();
    await act(async () => history.click());
    expect(animation()).toBe(firstAnimation);

    for (const [i, wins] of winCounts.entries()) {
      expect(animation()?.getAttribute('data-tier')).toBe(['three', 'five', 'ten', 'ongoing', 'ongoing'][i]);
      expect(animation()?.querySelector('.event-streak-score strong')?.textContent).toBe(String(wins));
      expect(host.querySelector('.event-streak-count')?.textContent).toBe(wins + ' 连胜');
      await act(async () => vi.advanceTimersByTimeAsync(1250));
    }
    expect(animation()).toBeNull();
    expect(seen).toEqual(['105', '105']);
    expect(host.querySelector('.event-streak-count')?.textContent).toBe('12 连胜');

    await act(async () => render('reloaded'));
    expect(seen).toEqual(['105', '105', '119']);
    expect(animation()).toBeNull();
    expect(host.querySelector('.event-streak-count')?.textContent).toBe('12 连胜');
  } finally {
    vi.useRealTimers();
  }
});
