import Decimal from 'decimal.js';
import { EMPTY_ACCOUNT, type AccountData, type Book, type Fill, type OpenOrder, type OrderIntent, type Position } from './types';

export const DEMO_ACCOUNT: AccountData = { ...EMPTY_ACCOUNT, balance: '10000', available: '10000' };

export function simulateOrder(account: AccountData, intent: OrderIntent, book: Book | undefined, oid: number, leverage: number) {
  const direction = intent.side === 'buy' ? 1 : -1;
  const position = account.positions.find(p => p.coin === intent.symbol);
  const oldSize = new Decimal(position?.szi ?? 0);
  let left = new Decimal(intent.size);
  if (intent.reduceOnly) {
    if (oldSize.isZero() || oldSize.isPositive() === (direction > 0)) throw new Error('只减仓订单必须与现有仓位方向相反。');
    left = Decimal.min(left, oldSize.abs());
  }
  const requested = left;
  const limit = new Decimal(intent.price);
  let cost = new Decimal(0);
  for (const level of book?.levels[direction > 0 ? 1 : 0] ?? []) {
    const price = new Decimal(level.px);
    if (left.isZero() || (direction > 0 ? price.gt(limit) : price.lt(limit))) break;
    const matched = Decimal.min(left, new Decimal(level.sz));
    left = left.minus(matched);
    cost = cost.plus(matched.mul(price));
  }
  const executed = requested.minus(left);
  if (intent.tif === 'Ioc' && executed.isZero()) throw new Error('滑点范围内没有成交。');
  const time = Date.now();
  const orders = account.orders.slice();
  if (intent.tif === 'Gtc' && left.gt(0)) {
    orders.unshift({ coin: intent.symbol, side: direction > 0 ? 'B' : 'A', limitPx: intent.price,
      sz: left.toFixed(), origSz: intent.size, oid, cloid: intent.cloid, timestamp: time, reduceOnly: intent.reduceOnly,
      isTrigger: false, isPositionTpsl: false, orderType: 'Limit', triggerCondition: 'N/A', triggerPx: '0', tif: 'Gtc' } as OpenOrder);
  }
  if (executed.isZero()) return { data: { ...account, orders }, executed: '0', resting: true };

  const average = cost.div(executed);
  const newSize = oldSize.plus(executed.mul(direction));
  const closed = oldSize.isZero() || oldSize.isPositive() === (direction > 0) ? new Decimal(0) : Decimal.min(executed, oldSize.abs());
  const realized = average.minus(position?.entryPx ?? 0).mul(closed).mul(oldSize.isNegative() ? -1 : 1);
  const balance = new Decimal(account.balance).plus(realized);
  const positions = account.positions.filter(p => p.coin !== intent.symbol);
  if (!newSize.isZero()) {
    const entry = oldSize.isZero() || newSize.isPositive() !== oldSize.isPositive() ? average
      : closed.gt(0) ? new Decimal(position?.entryPx ?? average)
        : oldSize.abs().mul(position?.entryPx ?? average).plus(cost).div(newSize.abs());
    const value = newSize.abs().mul(average);
    positions.push({ coin: intent.symbol, szi: newSize.toFixed(), entryPx: entry.toFixed(), positionValue: value.toFixed(),
      leverage: { type: 'cross', value: leverage }, marginUsed: value.div(leverage).toFixed(), liquidationPx: null,
      unrealizedPnl: '0', returnOnEquity: '0', maxLeverage: leverage, cumFunding: { allTime: '0', sinceOpen: '0', sinceChange: '0' } } as Position);
  }
  const available = Decimal.max(0, balance.minus(positions.reduce((sum, p) => sum.plus(p.marginUsed), new Decimal(0))));
  if (!intent.reduceOnly && available.isZero()) throw new Error('模拟保证金不足，请降低数量。');
  const fill: Fill = { coin: intent.symbol, px: average.toFixed(), sz: executed.toFixed(),
    side: direction > 0 ? 'B' : 'A', time, startPosition: oldSize.toFixed(), dir: intent.side,
    closedPnl: realized.toFixed(), hash: intent.cloid, oid, crossed: true, fee: '0', tid: oid, feeToken: 'USDC', twapId: null };
  const fills = [fill, ...account.fills].slice(0, 100);
  return { data: { balance: balance.toFixed(), available: available.toFixed(), positions, orders, fills },
    executed: executed.toFixed(), resting: intent.tif === 'Gtc' && left.gt(0) };
}
