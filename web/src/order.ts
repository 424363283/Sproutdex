import Decimal from 'decimal.js';
import type { Address, Book, Draft, Market, OrderIntent, ProtectionOrder, Side } from './types';
import { marketQuote } from './market';

export const MIN_NOTIONAL = 10;
export const DEFAULT_SLIPPAGE = '0.50';
export const MAX_SLIPPAGE = 5;
const TRIGGER_SLIPPAGE = 0.10;

function positive(value: string, label: string): Decimal {
  const input = value.trim();
  if (!/^(?:\d{1,18}(?:\.\d{0,12})?|\.\d{1,12})$/.test(input)) throw new Error('请输入有效的' + label);
  const amount = new Decimal(input);
  if (!amount.gt(0)) throw new Error(label + '必须大于 0');
  return amount;
}

export function validPrice(price: Decimal, sizeDecimals: number): boolean {
  return price.isInteger() || (price.sd() <= 5 && price.dp() <= 6 - sizeDecimals);
}

export function iocPrice(book: Book | undefined, side: Side, slippage: string, market: Market): string {
  const best = book?.levels[side === 'buy' ? 1 : 0][0]?.px;
  if (!best) throw new Error('当前盘口没有可成交报价');
  const slip = positive(slippage, '滑点');
  if (slip.gt(MAX_SLIPPAGE)) throw new Error('滑点上限为 ' + MAX_SLIPPAGE + '%');
  const reference = new Decimal(best);
  const raw = reference.mul(new Decimal(1).plus(slip.div(100).mul(side === 'buy' ? 1 : -1)));
  const price = roundedPrice(raw, side, market);
  if (!price.gt(0) || (side === 'buy' ? price.lt(reference) : price.gt(reference))) {
    throw new Error('当前滑点范围内没有有效的委托价格');
  }
  return price.toFixed();
}

function roundedPrice(price: Decimal, side: Side, market: Market) {
  const direction = side === 'buy' ? Decimal.ROUND_FLOOR : Decimal.ROUND_CEIL;
  const places = Math.max(0, Math.min(6 - market.szDecimals, 4 - price.e));
  return price.toDecimalPlaces(places, direction);
}

export function entryPrice(draft: Draft, market: Market, book: Book | undefined, stale: boolean) {
  if (draft.kind === 'market' && stale) throw new Error('行情已过期，请等待盘口恢复');
  const price = draft.kind === 'limit' ? positive(draft.price, '价格') : new Decimal(iocPrice(book, draft.side, draft.slippage, market));
  if (!validPrice(price, market.szDecimals)) throw new Error('价格精度不符合此合约的报价规则');
  return price;
}

export function entrySize(draft: Draft, market: Market, price: Decimal) {
  const amount = positive(draft.size, '数量');
  const size = draft.sizeUnit === 'quote' ? amount.div(price).toDecimalPlaces(market.szDecimals, Decimal.ROUND_DOWN) : amount;
  if (size.dp() > market.szDecimals) throw new Error(market.symbol + ' 数量最多 ' + market.szDecimals + ' 位小数');
  if (size.isZero()) throw new Error('金额低于此合约的最小数量');
  return size;
}

export function estimateMarketExecution(book: Book | undefined, side: Side, size: Decimal, limit: Decimal) {
  const levels = book?.levels[side === 'buy' ? 1 : 0] ?? [];
  if (!levels.length) return undefined;
  const best = new Decimal(levels[0]!.px);
  let rest = size;
  let value = new Decimal(0);
  for (const level of levels) {
    const price = new Decimal(level.px);
    if (side === 'buy' ? price.gt(limit) : price.lt(limit)) break;
    const fill = Decimal.min(rest, level.sz);
    rest = rest.minus(fill);
    value = value.add(fill.mul(price));
    if (rest.isZero()) return { value, slippage: value.div(size).div(best).minus(1).abs().mul(100).toNumber() };
  }
  return undefined;
}

export function makeCloid(): Address {
  return ('0x' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')) as Address;
}

function protectionOrders(draft: Draft, market: Market, entry: Decimal): ProtectionOrder[] {
  if (draft.reduceOnly) throw new Error('只减仓订单不能附带止盈止损');
  const closeSide = draft.side === 'buy' ? 'sell' : 'buy';
  const fields = [
    { kind: 'tp', value: draft.takeProfit, label: '止盈' },
    { kind: 'sl', value: draft.stopLoss, label: '止损' },
  ] as const;
  const orders: ProtectionOrder[] = [];
  for (const { kind, value, label } of fields) {
    if (!value?.trim()) continue;
    const trigger = positive(value, label + '价');
    if (!validPrice(trigger, market.szDecimals)) throw new Error(label + '价精度不符合此合约的报价规则');
    const above = (kind === 'tp') === (draft.side === 'buy');
    if (above ? trigger.lte(entry) : trigger.gte(entry)) {
      throw new Error(label + '价应' + (above ? '高于' : '低于') + '主单价格');
    }
    const price = roundedPrice(trigger.mul(closeSide === 'buy' ? 1 + TRIGGER_SLIPPAGE : 1 - TRIGGER_SLIPPAGE), closeSide, market);
    if (!price.gt(0)) throw new Error(label + '价过低，无法生成有效的保护限价');
    orders.push({ kind, triggerPrice: trigger.toFixed(), price: price.toFixed(), cloid: makeCloid() });
  }
  if (!orders.length) throw new Error('请至少填写一个止盈或止损价');
  return orders;
}

export function makeIntent(draft: Draft, market: Market, book: Book | undefined, stale: boolean, cloid = makeCloid()): OrderIntent {
  const price = entryPrice(draft, market, book, stale);
  const size = entrySize(draft, market, price);
  if (!draft.reduceOnly && marketQuote(market) === 'USDC' && price.mul(size).lt(MIN_NOTIONAL)) throw new Error('开仓委托金额至少为 10 USDC');
  const protection = draft.protect ? protectionOrders(draft, market, price) : undefined;
  return {
    symbol: market.symbol, asset: market.assetId, side: draft.side, price: price.toFixed(), size: size.toFixed(),
    reduceOnly: draft.reduceOnly, tif: draft.kind === 'limit' ? 'Gtc' : 'Ioc', cloid, ...(protection && { protection }),
  };
}
