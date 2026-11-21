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
  expect(attempts[0]?.body).toEqual({ symbol: 'BTC', seconds: 300, direction: 'up', amount: '100', revision: 1 });
  expect(document.body.querySelector('.event-toast')?.textContent).toContain('订单 #17 已受理');
  expect(host.querySelector('.events-shell > .ant-alert')).toBeNull();
  if (mobile) await act(async () => mobileTab('history').click());
  const position = historySection()?.querySelector('[aria-label="BTC/USD 持仓 #17"]');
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
