// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutcomeMetaResponse, SpotClearinghouseStateResponse } from '@nktkas/hyperliquid/api/info';
import { App } from './app';
import type { Mode, ServiceFee } from './types';

vi.mock('./chart', () => ({
  PriceChart: () => <div>价格图表</div>,
  TradingChart: () => <div>事件图表</div>,
}));
vi.mock('./hyperliquid', async importOriginal => {
  const live = await importOriginal<typeof import('./hyperliquid')>();
  return {
    ...live,
    signIn: vi.fn(async () => ({})),
    sendOrder: vi.fn(async () => { throw new TypeError('connection dropped'); }),
    readServiceFeeApproval: vi.fn(async () => 0),
    authorizeServiceFee: vi.fn(async () => {}),
    fetchOrderStatus: vi.fn(async () => ({ status: 'unknownOid' })),
    fetchLeverage: vi.fn(async () => ({ leverage: { type: 'cross', value: 5 }, availableToTrade: ['0', '0'] })),
    fetchFundingBalances: vi.fn(async () => ({ balances: [] })),
    fetchAccountAbstraction: vi.fn(async () => 'disabled'),
    fetchTradeFees: vi.fn(async () => ({ taker: '0.00045', maker: '0.00015' })),
    setLeverage: vi.fn(async () => {}),
  };
});

const predictionMeta: OutcomeMetaResponse = {
  outcomes: [{ outcome: 95, name: 'Winning team?', description: '', quoteToken: 'USDC',
    sideSpecs: [{ name: 'Yes' }, { name: 'No' }] }],
  questions: [],
};
const predictionSpot: SpotClearinghouseStateResponse = { tokenToAvailableAfterMaintenance: [[0, '100']], balances: [
  { coin: 'USDC', token: 0, total: '100', hold: '0', entryNtl: '0' },
  { coin: '+950', total: '100', hold: '0', entryNtl: '0' },
] };
vi.mock('./prediction-feed', async importOriginal => ({
  ...await importOriginal<typeof import('./prediction-feed')>(),
  usePredictionFeed: () => ({ meta: predictionMeta, templates: [], mids: { '#950': '0.5' }, failed: false }),
  usePredictionQuote: () => ({ book: null, trades: [], candles: [] }),
  usePredictionSettlement: () => undefined,
}));

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) { FakeSocket.sockets.push(this); }
  send() {}
  close() { this.readyState = 3; this.onclose?.(); }
  emit(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const user = '0x1111111111111111111111111111111111111111';

async function load(mode: Mode, withEvents = false, serviceFee: ServiceFee | null = null) {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, options?: RequestInit) => {
    if (url === '/v1/markets') return Response.json({ mode, markets: [{ symbol: 'BTC', assetId: 3, szDecimals: 5, maxLeverage: 40 }] });
    if (url === '/v1/trading-config') return Response.json({ mode, serviceFee });
    if (url === '/v1/events/markets' && withEvents) return Response.json({ markets: [] });
    if (serviceFee && String(url) === 'https://api.hyperliquid.xyz/info') {
      const { type } = JSON.parse(String(options?.body ?? '{}'));
      if (type === 'outcomeMeta') return Response.json(predictionMeta);
      if (type === 'spotClearinghouseState') return Response.json(predictionSpot);
      if (type === 'userAbstraction') return Response.json('unifiedAccount');
    }
    return Response.json([]);
  }));
  await act(async () => { root.render(<App />); });
  const socket = FakeSocket.sockets.find(s => String(s.url).includes('/v1/ws'))!;
  await act(async () => {
    socket.emit({ type: 'status', symbol: 'BTC', data: { stale: false }, ts: Date.now() });
    socket.emit({ type: 'book', symbol: 'BTC', data: { coin: 'BTC', time: Date.now(), levels: [
      [{ px: '63000', sz: '1', n: 1 }], [{ px: '63001', sz: '1', n: 1 }],
    ] }, ts: Date.now() });
  });
  return socket;
}

async function click(text: string, within = host as HTMLElement) {
  const element = [...within.querySelectorAll<HTMLElement>('button, [role="tab"], label:has(input[type="radio"])')]
    .find(control => control.getAttribute('aria-label') === text || control.textContent?.replace(/\s+/g, ' ').trim() === text);
  expect(element, text).toBeTruthy();
  const target = element!.querySelector<HTMLInputElement>('input[type="radio"]') ?? element!;
  expect(target.matches(':disabled, [aria-disabled="true"]'), text + ' disabled').toBe(false);
  await act(async () => { target.click(); });
}

async function input(label: string, value: string) {
  const element = host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
    addEventListener() {},
    removeEventListener() {},
  }));
  FakeSocket.sockets = [];
  sessionStorage.clear();
  localStorage.removeItem('vector-perps.workspace.v2');
  localStorage.removeItem('vector-perps.workspace.v3');
  localStorage.removeItem('vector-perps.workspace.v4');
  localStorage.removeItem('vector-perps.workspace.v5');
  localStorage.removeItem('vector-perps.workspace.v6');
  localStorage.removeItem('sprout.market-strip.v1');
  localStorage.removeItem('sprout.perpetual-positions.view');
  localStorage.removeItem('sprout:wallet:mainnet');
  localStorage.removeItem('sprout:wallet:testnet');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('trading desk', () => {
  it('offers simulated events alongside the mainnet trading desk', async () => {
    await load('mainnet', true);
    expect(host.querySelector('.market-mode')?.textContent).toContain('主网');
    expect(host.querySelector('a[aria-label="事件合约"]')?.getAttribute('href')).toBe('/events');
  });

  it('keeps the prediction market entrance visible beside event contracts on testnet', async () => {
    await load('testnet', true);
    const eventLink = host.querySelector('a[aria-label="事件合约"]');
    expect(eventLink?.nextElementSibling?.getAttribute('href')).toBe('/predictions');
    expect(eventLink?.nextElementSibling?.getAttribute('aria-label')).toBe('预测市场');
  });

  it('reviews and sends Builder Fees for prediction sells, and sends buys without a Builder Fee', async () => {
    const { authorizeServiceFee, fetchFundingBalances, readServiceFeeApproval, sendOrder, signIn } = await import('./hyperliquid');
    const previousURL = location.pathname + location.search + location.hash;
    const config: ServiceFee = { recipient: '0x2222222222222222222222222222222222222222', rateTenthsBps: 10 };
    const provider = {
      isMetaMask: true,
      request: vi.fn(async ({ method }: { method: string }) => method === 'eth_chainId' ? '0xa4b1' : [user]),
      on() {},
      removeListener() {},
    };
    vi.stubGlobal('ethereum', provider);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.mocked(fetchFundingBalances).mockResolvedValue(predictionSpot);
    vi.mocked(readServiceFeeApproval).mockResolvedValue(10).mockResolvedValueOnce(0);
    try {
      await load('mainnet', false, config);
      await act(async () => { host.querySelector<HTMLElement>('a[aria-label="预测市场"]')!.click(); });
      await act(async () => { await vi.dynamicImportSettled(); });
      await act(async () => { host.querySelector<HTMLElement>('.prediction-card-link')!.click(); });
      const ticket = () => host.querySelector<HTMLElement>('.prediction-ticket')!;
      await click('连接钱包', ticket());
      await act(async () => { await vi.dynamicImportSettled(); });
      await click('MetaMask', document.querySelector<HTMLElement>('[role=dialog]')!);
      await click('授权主网交易', ticket());
      await click('卖出', ticket());
      await input('限价', '0.5');
      await input('份额数量', '10');
      expect(ticket().querySelector('.prediction-estimate')?.textContent).toContain('Sprout 服务费0.01% · 约 0.0005 USDC');
      await act(async () => { ticket().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
      expect(sendOrder).not.toHaveBeenCalled();
      await click('确认服务费', ticket());
      await act(async () => { await vi.dynamicImportSettled(); });
      const dialog = document.querySelector<HTMLElement>('.prediction-service-fee-dialog')!;
      expect(dialog.textContent).toContain('卖出预测份额时');
      expect(dialog.textContent).toContain(config.recipient);
      await click('确认并核验授权', dialog);
      expect(authorizeServiceFee).toHaveBeenCalledWith('mainnet', provider, user, config);
      expect(sendOrder).not.toHaveBeenCalled();

      vi.mocked(sendOrder).mockResolvedValueOnce({ kind: 'resting', oid: 951 });
      await click('卖出 · 是', ticket());
      expect(sendOrder).toHaveBeenLastCalledWith({}, expect.objectContaining({ side: 'sell', symbol: '#950' }), expect.any(Number), config);

      await click('买入', ticket());
      await act(async () => { await vi.dynamicImportSettled(); });
      const estimate = ticket().querySelector('.prediction-estimate')?.textContent;
      expect(estimate).toContain('Sprout 服务费0%');
      expect(estimate).toContain('可用100 USDC');
      vi.mocked(sendOrder).mockResolvedValueOnce({ kind: 'resting', oid: 952 });
      await click('买入 · 是', ticket());
      expect(sendOrder).toHaveBeenLastCalledWith({}, expect.objectContaining({ side: 'buy', symbol: '#950' }), expect.any(Number), undefined);

      // A configuration refresh can finish while the order is checking market state.
      const fetchFixture = globalThis.fetch;
      let finishMarketCheck: (response: Response) => void;
      const checkingMarket = new Promise<Response>(resolve => { finishMarketCheck = resolve; });
      let pauseMarketCheck = true;
      vi.stubGlobal('fetch', (url: string | URL, options?: RequestInit) => {
        if (url === '/v1/trading-config') return Promise.resolve(Response.json({ mode: 'mainnet' }));
        if (pauseMarketCheck && String(url) === 'https://api.hyperliquid.xyz/info' && JSON.parse(String(options?.body ?? '{}')).type === 'outcomeMeta') {
          pauseMarketCheck = false;
          return checkingMarket;
        }
        return fetchFixture(url, options);
      });
      await click('卖出', ticket());
      await click('卖出 · 是', ticket());
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 61_000);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(ticket().querySelector('.prediction-estimate')?.textContent).toContain('Sprout 服务费0% · 配置暂不可用');
      await act(async () => { finishMarketCheck!(Response.json(predictionMeta)); });
      expect(ticket().textContent).toContain('服务费状态已更新');
      expect(sendOrder).toHaveBeenCalledTimes(2);
      vi.mocked(sendOrder).mockResolvedValueOnce({ kind: 'resting', oid: 953 });
      await click('卖出 · 是', ticket());
      expect(sendOrder).toHaveBeenLastCalledWith({}, expect.objectContaining({ side: 'sell', symbol: '#950' }), expect.any(Number), undefined);
    } finally {
      history.replaceState(null, '', previousURL);
      vi.mocked(fetchFundingBalances).mockResolvedValue({ balances: [] });
      vi.mocked(readServiceFeeApproval).mockResolvedValue(0);
      vi.mocked(authorizeServiceFee).mockClear();
      vi.mocked(signIn).mockClear();
      vi.mocked(sendOrder).mockReset();
    }
  });

  it('switches mobile holdings and orders inline and fills the ticket from the portfolio and book', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('(max-width: 767px)') || query === '(prefers-reduced-motion: reduce)',
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal('scrollTo', vi.fn());
    await load('demo');
    const desk = host.querySelector<HTMLElement>('#phone-trade-desk')!;
    const chart = host.querySelector<HTMLElement>('#phone-trade-chart')!;
    const views = () => host.querySelector<HTMLElement>('.phone-view-tabs')!;
    expect(desk.hidden).toBe(false);
    expect(chart.hidden).toBe(true);
    await click('启动模拟交易', desk);
    await input('数量', '0.001');
    await click('买入开多', desk);
    expect(desk.textContent).toContain('模拟成交 · 0.001 BTC');

    await input('数量', '0.002');
    const portfolio = desk.querySelector<HTMLElement>('#portfolio')!;
    const [positions, orders] = [...portfolio.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    const currentUrl = location.href;
    expect(positions?.getAttribute('aria-selected')).toBe('true');
    await act(async () => { orders?.click(); });
    expect(orders?.getAttribute('aria-selected')).toBe('true');
    expect(portfolio.querySelector('[role=tabpanel]')?.textContent).toContain('暂无委托');
    expect(desk.hidden).toBe(false);
    expect(desk.querySelector<HTMLInputElement>('input[aria-label="数量"]')?.value).toBe('0.002');
    expect(location.href).toBe(currentUrl);
    expect(host.querySelector('[role=dialog]')).toBeNull();
    await act(async () => { positions?.click(); });
    await act(async () => { await import('./account-table'); });
    const scrollIntoView = vi.fn();
    Object.assign(desk.querySelector('#order-form')!, { scrollIntoView });
    await click('平仓', portfolio);
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));
    expect(desk.hidden).toBe(false);
    expect((desk.querySelector<HTMLInputElement>('input[aria-label="数量"]'))?.value).toBe('0.001');
    expect(desk.querySelector<HTMLInputElement>('input[type=checkbox]')?.checked).toBe(true);
    await click('提交只减仓单', desk);

    await click('图表', views());
    expect(desk.hidden).toBe(true);
    expect(chart.hidden).toBe(false);
    expect(views().querySelector('[aria-pressed=true]')?.textContent).toBe('图表');
    await click('交易', views());
    const level = desk.querySelector<HTMLButtonElement>('.phone-book .bids')!;
    await act(async () => { level.click(); });
    expect(desk.querySelector<HTMLInputElement>('input[aria-label="价格"]')?.value).toBe('63000');
  });

  it('defaults to market and lets a zero-balance user adjust a percentage and inspect leverage', async () => {
    await load('mainnet');
    const ticket = host.querySelector<HTMLElement>('#order-form')!;
    const types = [...ticket.querySelectorAll('.order-types .ant-segmented-item-label')].map(el => el.textContent);
    expect(types).toEqual(['市价', '限价']);
    expect(ticket.querySelector('.order-types .ant-segmented-item-selected')?.textContent).toContain('市价');
    expect(ticket.querySelector('input[aria-label="价格"]')).toBeNull();
    expect(ticket.querySelector('input[aria-label="最大滑点"]')).toBeNull();
    expect(ticket.textContent).not.toContain('IOC 限价保护');
    expect(ticket.querySelector('.ticket-summary')?.textContent).toContain('预估 0% / 上限 0.50%');
    const slider = ticket.querySelector<HTMLElement>('[role=slider][aria-label="下单比例"]')!;
    expect(slider.tabIndex).toBe(0);
    await act(async () => { slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', keyCode: 35, bubbles: true })); });
    expect(slider.getAttribute('aria-valuenow')).toBe('100');
    const percent = ticket.querySelector<HTMLInputElement>('input[aria-label="下单比例百分数"]')!;
    await input('下单比例百分数', '1000');
    expect(percent.value).toBe('100');
    await input('下单比例百分数', '７５％');
    expect(percent.value).toBe('75');
    expect(slider.getAttribute('aria-valuenow')).toBe('75');
    await input('下单比例百分数', '-10');
    expect(percent.value).toBe('0');
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
    expect(ticket.querySelector<HTMLInputElement>('input[aria-label="数量"]')?.value).toBe('');
    await click('调整保证金模式和杠杆', ticket);
    await act(async () => { await vi.dynamicImportSettled(); });
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.textContent).toContain('全仓');
    expect(dialog.querySelector('input[aria-label="杠杆倍数"]')).toBeTruthy();
    expect(host.querySelector('.equity-panel')?.textContent).toMatch(/账户权益.*现货.*合约概览.*维持保证金.*全仓账户杠杆/);
  });

  it('shows market metrics in a fixed order even with an older saved layout', async () => {
    localStorage.setItem('sprout.market-strip.v1', JSON.stringify(['funding', 'market', 'last']));
    await load('demo');
    const strip = host.querySelector('.market-strip')!;
    const order = Array.from(strip.querySelectorAll<HTMLElement>('[data-market-module]'), el => el.dataset.marketModule);
    expect(order).toEqual(['market', 'last', 'mark', 'oracle', 'change', 'volume', 'interest', 'funding']);
    expect(Array.from(strip.querySelectorAll('button'))).toEqual([strip.querySelector('.market-trigger')]);
  });

  it('migrates a taller order rail with positions directly beneath the plots', async () => {
    vi.stubGlobal('innerWidth', 1441);
    localStorage.setItem('vector-perps.workspace.v2', JSON.stringify({
      wide: [
        { i: 'chart', x: 0, y: 0, w: 27, h: 23 },
        { i: 'book', x: 27, y: 0, w: 10, h: 23 },
        { i: 'order', x: 37, y: 0, w: 11, h: 36 },
      ],
    }));
    await load('demo');
    const migrated = JSON.parse(localStorage.getItem('vector-perps.workspace.v6')!).wide;
    expect(migrated).toEqual(expect.arrayContaining([
      expect.objectContaining({ i: 'chart', y: 0, h: 23 }),
      expect.objectContaining({ i: 'book', y: 0, h: 23 }),
      expect.objectContaining({ i: 'order', x: 37, y: 0, h: 36 }),
      expect.objectContaining({ i: 'portfolio', x: 0, y: 23, w: 37, h: 26 }),
    ]));
    expect(host.querySelector('[data-workspace-panel="portfolio"] #portfolio button.workspace-grip')).toBeTruthy();
  });

  it('aligns a previously saved docked order rail and expands the default holdings panel', async () => {
    vi.stubGlobal('innerWidth', 1441);
    localStorage.setItem('vector-perps.workspace.v3', JSON.stringify({
      wide: [
        { i: 'chart', x: 0, y: 0, w: 27, h: 28 },
        { i: 'book', x: 27, y: 0, w: 10, h: 28 },
        { i: 'order', x: 37, y: 0, w: 10, h: 38 },
        { i: 'portfolio', x: 0, y: 28, w: 37, h: 10 },
      ],
    }));
    await load('demo');
    const migrated = JSON.parse(localStorage.getItem('vector-perps.workspace.v6')!).wide;
    expect(migrated).toEqual(expect.arrayContaining([
      expect.objectContaining({ i: 'chart', h: 25 }),
      expect.objectContaining({ i: 'book', h: 25 }),
      expect.objectContaining({ i: 'order', x: 37, w: 11, h: 38 }),
      expect.objectContaining({ i: 'portfolio', y: 25, h: 26 }),
    ]));
  });

  it('upgrades the preceding layout to 520px without shrinking its chart', async () => {
    vi.stubGlobal('innerWidth', 1441);
    localStorage.setItem('vector-perps.workspace.v4', JSON.stringify({
      wide: [
        { i: 'chart', x: 0, y: 0, w: 27, h: 25 },
        { i: 'book', x: 27, y: 0, w: 10, h: 25 },
        { i: 'order', x: 37, y: 0, w: 11, h: 38 },
        { i: 'portfolio', x: 0, y: 25, w: 37, h: 13 },
      ],
    }));
    await load('demo');
    const height = (id: string) => host.querySelector<HTMLElement>(`[data-workspace-panel="${id}"]`)?.style.height;
    expect(height('chart')).toBe('500px');
    expect(height('portfolio')).toBe('520px');
  });

  it('reduces the old default height and matching docked rail but keeps their saved positions', async () => {
    vi.stubGlobal('innerWidth', 1441);
    localStorage.setItem('vector-perps.workspace.v5', JSON.stringify({
      wide: [
        { i: 'chart', x: 0, y: 0, w: 27, h: 25 },
        { i: 'book', x: 27, y: 0, w: 10, h: 25 },
        { i: 'order', x: 37, y: 0, w: 11, h: 61 },
        { i: 'portfolio', x: 0, y: 25, w: 37, h: 36 },
      ],
    }));
    await load('demo');
    const migrated = JSON.parse(localStorage.getItem('vector-perps.workspace.v6')!).wide;
    expect(migrated).toEqual(expect.arrayContaining([
      expect.objectContaining({ i: 'chart', y: 0, h: 25 }),
      expect.objectContaining({ i: 'order', x: 37, y: 0, h: 51 }),
      expect.objectContaining({ i: 'portfolio', y: 25, h: 26 }),
    ]));
    expect(host.querySelector<HTMLElement>('[data-workspace-panel="portfolio"]')?.style.height).toBe('520px');
  });

  it('switches book views and keeps the chosen side when returning from recent trades', async () => {
    await load('demo');
    const book = host.querySelector<HTMLElement>('#orderbook-panel')!;
    expect(book.querySelector('.ask-side[data-reversed]')).toBeTruthy();
    expect(book.querySelectorAll('.book-view-switch input[type="radio"]')).toHaveLength(3);
    expect(book.querySelector('.book-view-switch')?.textContent).not.toContain('买卖并排');
    await click('仅买盘', book);
    expect(book.querySelector('.ask-side')).toBeNull();
    await click('仅卖盘', book);
    expect(book.querySelector('.bid-side')).toBeNull();
    await click('最近成交', book);
    expect(book.querySelector('.depth-toolbar')).toBeNull();
    await click('订单簿', book);
    expect(book.querySelector('.bid-side')).toBeNull();
    const ask = book.querySelector<HTMLButtonElement>('.ask-side .depth-row')!;
    await act(async () => { ask.click(); });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="价格"]')?.value).toBe('63001');
  });

  it('restores the default grid after moving a panel with the keyboard', async () => {
    await load('demo');
    const book = host.querySelector<HTMLElement>('[data-workspace-panel="book"]')!;
    const grip = book.querySelector('button.workspace-grip')!;
    const initial = book.style.transform;
    await act(async () => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); });
    expect(book.style.transform).not.toBe(initial);
    await act(async () => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(book.style.transform).toBe(initial);
  });

  it('pauses public market data while hidden and reconnects without retaining a stale book', async () => {
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const emitVisibility = () => document.dispatchEvent(new Event('visibilitychange'));
    try {
      const socket = await load('demo');
      const status = host.querySelector('.statusbar')!;
      expect(status.textContent).toContain('行情已连接');

      visibility.mockReturnValue(true);
      await act(async () => { emitVisibility(); });
      expect(socket.readyState).toBe(3);
      expect(status.textContent).toContain('等待行情');
      expect(FakeSocket.sockets).toHaveLength(1);

      visibility.mockReturnValue(false);
      await act(async () => { emitVisibility(); });
      expect(FakeSocket.sockets).toHaveLength(2);
      expect(status.textContent).toContain('等待行情');
      await act(async () => {
        const resumed = FakeSocket.sockets.at(-1)!;
        resumed.emit({ type: 'status', symbol: 'BTC', data: { stale: false } });
        resumed.emit({ type: 'book', symbol: 'BTC', data: { coin: 'BTC', time: Date.now(), levels: [
          [{ px: '65000', sz: '1', n: 1 }], [{ px: '65001', sz: '1', n: 1 }],
        ] } });
      });
      expect(status.textContent).toContain('行情已连接');
      expect(host.querySelector('.bid-side')?.textContent).toContain('65,000.00');
    } finally {
      visibility.mockRestore();
    }
  });

  it('uses the newest book for a market order before the next UI batch', async () => {
    const socket = await load('demo');
    await click('启动模拟交易');
    await click('市价');
    await input('数量', '0.001');
    await import('./account-table');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await act(async () => {
      socket.emit({ type: 'book', symbol: 'BTC', data: { coin: 'BTC', time: Date.now(), levels: [
        [{ px: '65000', sz: '1', n: 1 }], [{ px: '65001', sz: '1', n: 1 }],
      ] } });
    });
    expect(host.querySelector('.ask-side')?.textContent).toContain('63,001.00');
    await click('提交做多单');
    vi.useRealTimers();
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector('#portfolio .position-details')?.textContent).toContain('65,001.00');
  });

  it('opens and closes a simulated position and places and cancels a resting limit order', async () => {
    await load('demo');
    await click('启动模拟交易');
    await click('市价');
    await input('数量', '0.001');
    await click('提交做多单');
    expect(host.textContent).toContain('模拟成交 · 0.001 BTC');
    await act(async () => { await import('./account-table'); });
    const portfolio = host.querySelector<HTMLElement>('#portfolio')!;
    expect(portfolio.querySelector('.position-details')?.textContent).toContain('0.001');
    await click('表格', portfolio);
    expect(portfolio.querySelector('tbody')?.textContent).toContain('0.001');
    expect(localStorage.getItem('sprout.perpetual-positions.view')).toBe('table');
    const position = host.querySelector('button[aria-label="调整保证金模式和杠杆"]');
    expect(position).toBeTruthy();

    await click('卖出 / 做空');
    const reduce = host.querySelector<HTMLInputElement>('#order-form input[type="checkbox"]')!;
    await act(async () => { reduce.click(); });
    await click('提交只减仓单');
    expect(host.textContent).toContain('暂无持仓');

    await click('买入 / 做多');
    await act(async () => { reduce.click(); });
    await click('限价');
    await input('价格', '62000');
    await click('提交做多单');
    await click('当前委托 1');
    expect(host.querySelector('tbody')?.textContent).toContain('62,000.00');
    await click('撤单');
    expect(host.textContent).toContain('暂无委托');
  });

  it('puts detected wallets first and exposes official installation links for the other supported wallets', async () => {
    const request = vi.fn();
    const trust = { request, isMetaMask: true, isTrustWallet: true };
    const bitget = { request };
    vi.stubGlobal('ethereum', trust);
    vi.stubGlobal('bitkeep', { ethereum: bitget });
    await load('testnet');
    await click('连接钱包');
    await act(async () => { await vi.dynamicImportSettled(); });

    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    const rows = () => [...dialog.querySelectorAll('.wallet-option')];
    const labels = () => rows().map(row => row.getAttribute('aria-label'));
    expect(labels()).toEqual([
      'Trust Wallet', 'Bitget Wallet', '安装 MetaMask', '安装 Rainbow', '安装 OKX Wallet',
    ]);
    expect(rows().filter(row => row.getAttribute('data-installed') === 'true')).toHaveLength(2);
    expect(dialog.querySelector('[aria-label="安装 OKX Wallet"]')?.getAttribute('href')).toBe('https://web3.okx.com/download');
    expect(request).not.toHaveBeenCalled();

    await act(async () => {
      vi.stubGlobal('okxwallet', { request });
      window.dispatchEvent(new Event('ethereum#initialized'));
    });
    expect(labels()).toEqual([
      'Trust Wallet', 'OKX Wallet', 'Bitget Wallet', '安装 MetaMask', '安装 Rainbow',
    ]);
    expect(request).not.toHaveBeenCalled();
  });

  it('restores an authorized wallet and its existing event session after refresh', async () => {
    let selectedAddress = user;
    const provider = {
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [selectedAddress];
        if (method === 'eth_chainId') return '0xa4b1';
        throw new Error('Unexpected wallet method ' + method);
      }),
      on() {},
      removeListener() {},
    };
    vi.stubGlobal('ethereum', provider);
    const previousURL = location.pathname + location.search + location.hash;
    history.replaceState(null, '', '/events');
    const sessionReads = vi.fn();
    let validSession = true;
    let sessionAvailable = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/v1/markets') return Response.json({ mode: 'mainnet', markets: [{ symbol: 'BTC', assetId: 3, szDecimals: 5, maxLeverage: 40 }] });
      if (url === '/v1/trading-config') return Response.json({ mode: 'mainnet', serviceFee: null });
      if (url === '/v1/session') {
        sessionReads();
        if (!sessionAvailable) return new Response(null, { status: 503 });
        return validSession ? Response.json({ mode: 'mainnet', address: user }) : Response.json({}, { status: 401 });
      }
      if (url === '/v1/session/logout') {
        validSession = false;
        return new Response(null, { status: 204 });
      }
      if (url === '/v1/events/markets') return Response.json({
        revision: 1, enabled: true, maxOpen: 3, serverTime: new Date().toISOString(),
        quotes: {}, markets: [{ symbol: 'BTC', seconds: 300, profitBps: 8500, minAmount: '1', maxAmount: '100', enabled: true }],
      });
      if (url === '/v1/events/account') return Response.json({ funding: '0', event: '25', frozen: '0', open: 0, credited: true });
      if (url.startsWith('/v1/real-events/')) return Response.json({}, { status: 404 });
      if (url.startsWith('/v1/events/chart?')) return Response.json([]);
      return Response.json({ items: [] });
    }));

    async function mount() {
      await act(async () => { root.render(<App />); });
      await act(async () => { await vi.dynamicImportSettled(); });
    }

    function walletLabel() { return host.querySelector('.wallet-button')?.textContent; }

    try {
      await mount();
      await click('连接钱包');
      await act(async () => { await vi.dynamicImportSettled(); });
      await click('浏览器钱包', document.querySelector<HTMLElement>('[role=dialog]')!);
      expect(walletLabel()).toContain('0x1111…1111');
      expect(localStorage.getItem('sprout:wallet:mainnet')).toBe(JSON.stringify({ connectorId: 'injected', address: user }));

      await act(async () => root.unmount());
      const { walletConfig, getConnections, disconnectWallet } = await import('./wallet');
      const active = getConnections(walletConfig).find(connection => connection.connector.id === 'injected');
      expect(active).toBeDefined();
      await disconnectWallet(walletConfig, { connector: active!.connector });
      provider.request.mockClear();
      sessionReads.mockClear();
      sessionAvailable = false;
      root = createRoot(host);
      await mount();

      expect(walletLabel()).toContain('0x1111…1111');
      expect(sessionReads).toHaveBeenCalled();
      expect(host.querySelector('button[type="submit"]')?.textContent).toContain('正在检查钱包会话');
      sessionAvailable = true;
      await act(async () => { window.dispatchEvent(new Event('sprout:wallet-session')); });
      expect(host.querySelector('[aria-label="事件合约下单"]')?.textContent).toContain('25');
      expect(host.querySelector('button[type="submit"]')?.textContent).not.toContain('签名验证钱包');
      expect(provider.request.mock.calls.every(([request]) => ['eth_accounts', 'eth_chainId'].includes(request.method))).toBe(true);

      await act(async () => root.unmount());
      await disconnectWallet(walletConfig, { connector: active!.connector });
      selectedAddress = '0x2222222222222222222222222222222222222222';
      root = createRoot(host);
      await mount();
      expect(walletLabel()).toContain('连接钱包');
      expect(walletLabel()).not.toContain('0x2222…2222');

      selectedAddress = user;
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(walletLabel()).toContain('0x1111…1111');
      await click('0x1111…1111');
      const logout = document.querySelector<HTMLElement>('[role="menuitem"]:last-child');
      expect(logout?.textContent).toContain('断开连接');
      await act(async () => { logout?.click(); });
      expect(localStorage.getItem('sprout:wallet:mainnet')).toBeNull();
      await act(async () => root.unmount());
      root = createRoot(host);
      provider.request.mockClear();
      await mount();
      expect(walletLabel()).toContain('连接钱包');
      expect(provider.request).not.toHaveBeenCalled();
    } finally {
      history.replaceState(null, '', previousURL);
    }
  });

  it('keeps mainnet pending orders separate and reconciles them from the mainnet account stream', async () => {
    const { sendOrder, setLeverage, signIn } = await import('./hyperliquid');
    const events = new Map<string, Set<(accounts: string[]) => void>>();
    const provider = {
      request: vi.fn(async ({ method }) => {
        if (method === 'eth_chainId') return '0xa4b1';
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [user];
        return [];
      }),
      on(event: string, callback: (accounts: string[]) => void) {
        if (!events.has(event)) events.set(event, new Set());
        events.get(event)!.add(callback);
      },
      removeListener: (event: string, callback: (accounts: string[]) => void) => events.get(event)?.delete(callback),
    };
    const defaultWallet = { ...provider, request: vi.fn(), isMetaMask: true };
    vi.stubGlobal('ethereum', defaultWallet);
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
      detail: { info: { uuid: '74298d48-4016-426e-870a-9cb6a86987e2', rdns: 'io.rabby', name: 'Rabby' }, provider },
    }));
    window.addEventListener('eip6963:requestProvider', announce);
    try {
      sessionStorage.setItem('vector:testnet:pending:' + user, JSON.stringify([
        { id: '0x01010101010101010101010101010101', symbol: 'BTC', type: 'order', until: Date.now() + 15000 },
      ]));
      const bookSocket = await load('mainnet');
      expect(new URL(bookSocket.url).searchParams.get('mode')).toBe('mainnet');
      expect(host.querySelector('.market-mode')?.textContent).toContain('主网');
      expect(host.querySelector('a[href*="hyperliquid-testnet"]')).toBeNull();
      await click('连接钱包');
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(provider.request).not.toHaveBeenCalled();
      const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
      expect(dialog.textContent).toContain('MetaMask');
      expect(dialog.textContent).toContain('Sprout 上的主网');
      expect(dialog.textContent).not.toMatch(/Hyperliquid|HyperCore/);
      await click('Rabby', dialog);
    } finally {
      window.removeEventListener('eip6963:requestProvider', announce);
    }
    await click('调整保证金模式和杠杆');
    await act(async () => { await vi.dynamicImportSettled(); });
    const leverageForm = document.querySelector<HTMLElement>('#leverage-settings')!;
    const leverage = leverageForm.querySelector<HTMLElement>('[role=slider]')!;
    await act(async () => { leverage.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', keyCode: 35, bubbles: true })); });
    expect(signIn).not.toHaveBeenCalled();
    await click('授权交易并调整', leverageForm.closest<HTMLElement>('[role=dialog]')!);
    expect(signIn).toHaveBeenCalledWith('mainnet', provider, user);
    expect(setLeverage).toHaveBeenCalledWith({}, 3, 40, true);
    expect(defaultWallet.request).not.toHaveBeenCalled();
    const bookSocket = FakeSocket.sockets.find(s => String(s.url).includes('/v1/ws'))!;
    await act(async () => {
      bookSocket.emit({ type: 'fastBook', symbol: 'BTC', data: { coin: 'BTC', time: Date.now(), levels: [
        [{ px: '66000', sz: '1', n: 1 }], [{ px: '66001', sz: '1', n: 1 }],
      ] } });
    });
    expect(host.querySelector('.ask-side')?.textContent).toContain('66,001.00');
    await click('市价');
    await input('数量', '0.001');
    await click('提交做多单');
    expect(host.textContent).toContain('待确认');
    expect(sendOrder).toHaveBeenCalledTimes(1);
    const intent = vi.mocked(sendOrder).mock.calls[0]![1];
    expect(intent).toMatchObject({ price: '66331', tif: 'Ioc' });
    expect(sessionStorage.getItem('vector:mainnet:pending:' + user)).toContain(intent.cloid);
    const socket = FakeSocket.sockets.find(s => s.url === 'wss://api.hyperliquid.xyz/ws')!;
    await act(async () => { socket.emit({ channel: 'orderUpdates', data: [{ order: { cloid: intent.cloid, oid: 999 }, status: 'open' }] }); });
    expect(host.textContent).toContain('已确认委托状态');
    expect(host.textContent).not.toContain('等待订单确认');
    await act(async () => { for (const listener of events.get('accountsChanged') ?? []) listener(['0x2222222222222222222222222222222222222222']); });
    expect(host.textContent).toContain('授权交易');
    expect(host.textContent).toContain('0x2222…2222');
  });
});
