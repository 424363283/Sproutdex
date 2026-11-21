export const eventDurations = [60, 180, 300, 600, 900, 1800, 3600] as const;
export type EventSymbol = string;
export type EventAsset = { symbol: EventSymbol; name: string; oracleSymbol: string };
export const legacyEventAssets: EventAsset[] = [
  { symbol: 'BTC', name: '比特币', oracleSymbol: 'BTC' },
  { symbol: 'ETH', name: '以太坊', oracleSymbol: 'ETH' },
];
export function eventAssetLabel({ symbol, name }: EventAsset) {
  return symbol === 'BTC' || symbol === 'ETH' ? symbol + '/USD' : name + ' · ' + symbol + '/USD';
}
export type EventMarket = {
  symbol: EventSymbol;
  seconds: number;
  maxOpen?: number;
  profitBps: number;
  upProfitBps?: number;
  downProfitBps?: number;
  minAmount: string;
  maxAmount: string;
  enabled: boolean;
};
export type EventPolicy = {
  revision: number;
  enabled: boolean;
  maxOpen?: number;
  maxOpenBySymbol?: Record<EventSymbol, number>;
  enabledBySymbol?: Record<EventSymbol, boolean> | null;
  markets: EventMarket[];
};
export function eventAssetEnabled(policy: EventPolicy, symbol: EventSymbol) {
  return policy.enabledBySymbol ? policy.enabledBySymbol[symbol] === true :
    policy.markets.some(row => row.symbol === symbol && row.enabled);
}
export type EventQuote = { id: string; price: string; observedAt: string };
export type EventBar = { time: string; open: string; high: string; low: string; close: string };
export type EventNamespace = "events" | "real-events";
export type EventMarkets = EventPolicy & {
  cashNetwork?: "mainnet" | "testnet";
  cashReady?: boolean;
  assets?: EventAsset[];
  source: string;
  serverTime: string;
  quotes: Partial<Record<EventSymbol, EventQuote>>;
};
export type EventAccount = {
  funding: string; event: string; frozen: string; credited: boolean; open: number; orderPaused?: boolean;
  pending?: number; pendingByMarket?: Record<string, number>; riskMaxAmount?: string; riskMaxOpen?: number; riskExpiresAt?: string;
};
export type EventOrderRequest = {
  requestId?: string; orderId?: string; journalId?: string; status?: 'pending' | 'filled' | 'rejected'; errorCode?: string;
};
export type EventOrderTotals = { orders: number; open: number; wins: number; losses: number; ties: number; voids: number; staked: string; net: string };
export type EventOutcome = 'open' | 'win' | 'loss' | 'tie' | 'void';
export const eventOutcomes: Record<EventOutcome, string> = {
  open: '等待结算', win: '盈利', loss: '亏损', tie: '平局退款', void: '行情异常退款',
};
export type EventOrder = {
  id: string;
  address?: string;
  revision: number;
  symbol: EventSymbol;
  direction: 'up' | 'down';
  stake: string;
  profit: string;
  profitBps: number;
  entryPrice: string;
  entryObservedAt: string;
  acceptedAt: string;
  expiresAt: string;
  closePrice?: string;
  closeObservedAt?: string;
  nextObservedAt?: string;
  outcome: EventOutcome;
  settledAt?: string;
  reason?: string;
  payout?: string;
};
export type EventLedger = {
  id: string;
  kind: string;
  orderId?: string;
  createdAt: string;
  postings: { from: string; to: string; amount: string }[];
};
export type EventPage<T> = { items: T[]; nextCursor?: string };
export type EventHistoryView = 'open' | 'closed' | 'ledger';
export type EventHistoryItems = { kind: 'orders'; data: EventPage<EventOrder> } | { kind: 'ledger'; data: EventPage<EventLedger> };
export type EventAction = { key: string; path: '/demo-credit' | '/transfers' | '/orders' | '/cash/deposit' | '/cash/withdrawal'; body: object };

export async function readEventHistory(view: EventHistoryView, cursor: string, owner: string, signal: AbortSignal, namespace?: EventNamespace): Promise<EventHistoryItems> {
  const query = new URLSearchParams(cursor ? { cursor } : {});
  if (view === 'ledger') return { kind: 'ledger', data: await eventRequest<EventPage<EventLedger>>('/ledger?' + query, { owner, signal, namespace }) };
  query.set('status', view);
  return { kind: 'orders', data: await eventRequest<EventPage<EventOrder>>('/orders?' + query, { owner, signal, namespace }) };
}

export function eventCountdown(expiresAt: string, now: number) {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  return seconds > 0 ? String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0') : '结算中';
}

export async function fetchEventPositions(owner: string, signal: AbortSignal, namespace?: EventNamespace) {
  const orders: EventOrder[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ status: 'open' });
    if (cursor) query.set('cursor', cursor);
    const page = await eventRequest<EventPage<EventOrder>>('/orders?' + query, { owner, signal, namespace });
    orders.push(...page.items);
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor)) throw new Error('Invalid event orders cursor');
      seen.add(cursor);
    }
  } while (cursor);
  return orders;
}

export function eventProfitBps(market: EventMarket, direction: 'up' | 'down') {
  return (direction === 'up' ? market.upProfitBps : market.downProfitBps) ?? market.profitBps;
}

const eventPercent = new Intl.NumberFormat('zh-CN', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 2 });
export const eventRateText = (bps: number) => eventPercent.format(bps / 10000);
export type EventRateRanges = ReadonlyMap<EventSymbol, readonly [number, number]>;

export function eventRateRanges(markets: EventMarket[]): EventRateRanges {
  const ranges = new Map<EventSymbol, readonly [number, number]>();
  for (const market of markets) {
    const up = eventProfitBps(market, 'up');
    const down = eventProfitBps(market, 'down');
    const previous = ranges.get(market.symbol);
    const low = Math.min(up, down, previous?.[0] ?? up);
    const high = Math.max(up, down, previous?.[1] ?? up);
    ranges.set(market.symbol, [low, high]);
  }
  return ranges;
}

export function eventRateRangeText(range?: readonly [number, number]) {
  return range ? eventRateText(range[0]) + '–' + eventRateText(range[1]) : '—';
}

const errorMessages: Record<string, string> = {
  event_quote_unavailable: '参考行情暂不可用，请等待读取新报价。',
  event_rules_changed: '交易规则已更新，请核对后重新确认。',
  event_orders_paused: '此期限暂不接受新订单。',
  event_quote_timeout: '未能在时限内取得有效行情，本单已取消。',
  event_price_deviation: '成交参考价超过你设定的最大偏差，请重新确认。',
  event_risk_amount_limit: '钱包单笔额度已调整，请按当前额度重新确认。',
  event_risk_order_limit: '已达该钱包风控订单上限，请等待现有订单结算。',
  event_market_exposure_limit: '该市场当前已达全站赔付上限，请稍后再试。',
  event_risk_paused: '该钱包已暂停开新单，请联系运营核查。',
  event_order_limit: '已达未结算订单上限。',
  event_symbol_order_limit: '已达该币种的未结算订单总上限。',
  event_duration_order_limit: '已达该币种和期限的未结算订单上限。',
  event_order_amount_out_of_range: '请输入单笔金额范围内的数值。',
  event_insufficient_balance: '可用余额不足。',
  event_insufficient_reserve: '平台赔付储备不足，暂不接受此笔订单。',
  event_cash_reconciliation_paused: '托管余额正在对账，暂不可执行此操作。',
  event_cash_limit: '金额超过资金限额。',
  event_cash_wrong_network: '当前钱包会话与事件合约资金网络不同。',
  event_already_credited: '该钱包已经领取过模拟资金。',
  event_wallet_changed: '钱包会话已变化，请重新验证当前钱包。',
  wallet_session_required: '请重新验证钱包。',
  event_request_conflict: '此请求已对应其他操作，请刷新账户后重试。',
  invalid_event_transfer: '请输入有效金额，最多 6 位小数。',
  invalid_event_order: '请核对选择的期限和金额。',
};

export class EventRequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super((code && errorMessages[code]) || '暂时无法访问事件合约服务。');
  }
}

export function eventErrorText(error: unknown) {
  return error instanceof EventRequestError ? error.message : '网络暂不可用，请稍后重试。';
}

export async function eventRequest<T>(path: string, options: { signal?: AbortSignal; owner?: string; action?: EventAction; namespace?: EventNamespace } = {}) {
  const timeout = AbortSignal.timeout(8000);
  const headers = new Headers();
  if (options.owner) headers.set('X-Sprout-Wallet', options.owner);
  if (options.action) {
    headers.set('Content-Type', 'application/json');
    headers.set('Idempotency-Key', options.action.key);
  }
  const response = await fetch('/v1/' + (options.namespace ?? 'events') + path, {
    credentials: 'same-origin', cache: 'no-store', headers,
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    ...(options.action ? { method: 'POST', body: JSON.stringify(options.action.body) } : {}),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as { error?: string };
    throw new EventRequestError(response.status, error.error);
  }
  return await response.json() as T;
}


export async function waitForEventOrder(initial: EventOrderRequest, owner: string, namespace: EventNamespace) {
  let result = initial;
  const deadline = Date.now() + 8000;
  while (result.status === 'pending' && result.requestId && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 400));
    result = await eventRequest<EventOrderRequest>('/orders/requests/' + encodeURIComponent(result.requestId), { owner, namespace });
  }
  if (result.status === 'rejected') throw new EventRequestError(409, result.errorCode);
  if (!result.orderId) throw new EventRequestError(503);
  return result;
}
