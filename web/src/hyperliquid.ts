import { HttpRequestError, HttpTransport, ValidationError } from '@nktkas/hyperliquid';
import { ApiRequestError, approveAgent, approveBuilderFee, cancel, order, updateLeverage, usdClassTransfer, type ExchangeSingleWalletConfig, type OrderResponse } from '@nktkas/hyperliquid/api/exchange';
import { activeAssetData, maxBuilderFee, orderStatus, portfolio, spotClearinghouseState, spotMetaAndAssetCtxs, userAbstraction, userFees, userNonFundingLedgerUpdates, type UserAbstractionResponse } from '@nktkas/hyperliquid/api/info';
import { createWalletClient, custom, type EIP1193Provider } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { serviceFeePercent } from './service-fee';
import { ACTION_WINDOW_MS, type Address, type LiveMode, type Mode, type OpenOrder, type OrderIntent, type ServiceFee, type TradeFees } from './types';

const transportOptions = { timeout: 7000, fetchOptions: { redirect: 'error' } } as const;
const transports: Record<LiveMode, HttpTransport> = {
  mainnet: new HttpTransport({ ...transportOptions, isTestnet: false }),
  testnet: new HttpTransport({ ...transportOptions, isTestnet: true }),
};
export const mainnetInfo = { transport: transports.mainnet };
export type Provider = EIP1193Provider;
export type AccountAbstraction = UserAbstractionResponse | 'dexAbstraction';

export type OrderResult =
  | { kind: 'resting'; oid: number; protectionIssue?: boolean }
  | { kind: 'filled'; oid: number; size: string; protectionIssue?: boolean }
  | { kind: 'pending' };

export async function signIn(mode: LiveMode, provider: Provider, address: Address) {
  const transport = transports[mode];
  const wallet = createWalletClient({ account: address, transport: custom(provider, { retryCount: 0 }) });
  const agent = privateKeyToAccount(generatePrivateKey());
  // A dedicated name preserves the user's unnamed agent and replaces this app's previous session.
  await approveAgent({ transport, wallet }, { agentAddress: agent.address, agentName: 'Sprout' });
  return { transport, wallet: agent } satisfies ExchangeSingleWalletConfig;
}

export async function authorizeServiceFee(mode: LiveMode, provider: Provider, address: Address, fee: ServiceFee) {
  const wallet = createWalletClient({ account: address, transport: custom(provider, { retryCount: 0 }) });
  await approveBuilderFee({ transport: transports[mode], wallet }, {
    builder: fee.recipient, maxFeeRate: serviceFeePercent(fee),
  });
}

export function readServiceFeeApproval(mode: LiveMode, owner: Address, recipient: Address, signal?: AbortSignal) {
  return maxBuilderFee({ transport: transports[mode] }, { user: owner, builder: recipient }, signal);
}

export async function sendOrder(session: ExchangeSingleWalletConfig, intent: OrderIntent, expiresAfter: number, fee?: ServiceFee): Promise<OrderResult> {
  const parent = { a: intent.asset, b: intent.side === 'buy', p: intent.price, s: intent.size, r: intent.reduceOnly,
    t: { limit: { tif: intent.tif } }, c: intent.cloid };
  const children = intent.protection?.map(child => ({
    a: parent.a, b: !parent.b, p: child.price, s: parent.s, r: true,
    t: { trigger: { isMarket: true, triggerPx: child.triggerPrice, tpsl: child.kind } }, c: child.cloid,
  })) ?? [];
  let statuses: OrderResponse['response']['data']['statuses'];
  try {
    const res = await order(session, {
      orders: [parent, ...children], grouping: children.length ? 'normalTpsl' : 'na',
      ...(fee && { builder: { b: fee.recipient, f: fee.rateTenthsBps } }),
    }, { expiresAfter });
    statuses = res.response.data.statuses;
  } catch (error) {
    if (!(error instanceof ApiRequestError) || !children.length) throw error;
    const raw = error.response as Partial<OrderResponse> | undefined;
    const reported = raw?.status === 'ok' && raw.response?.type === 'order' ? raw.response.data?.statuses : undefined;
    const main = reported?.[0];
    // The SDK throws for any rejected child even when the parent was accepted.
    if (!reported || !main || typeof main !== 'object' || !('resting' in main || 'filled' in main)) throw error;
    statuses = reported;
  }
  const status = statuses[0];
  const protectionIssue = children.length > 0 && (
    statuses.length < children.length + 1 || statuses.slice(1).some(child => typeof child === 'object' && 'error' in child)
  );
  if (status && typeof status === 'object') {
    if ('resting' in status) return { kind: 'resting', oid: status.resting.oid, ...(protectionIssue && { protectionIssue }) };
    if ('filled' in status) return { kind: 'filled', oid: status.filled.oid, size: status.filled.totalSz, ...(protectionIssue && { protectionIssue }) };
  }
  return { kind: 'pending' };
}

export async function cancelOrder(session: ExchangeSingleWalletConfig, asset: number, item: Pick<OpenOrder, 'oid'>, expiresAfter: number) {
  await cancel(session, { cancels: [{ a: asset, o: item.oid }] }, { expiresAfter });
}

export async function setLeverage(session: ExchangeSingleWalletConfig, asset: number, leverage: number, isCross: boolean) {
  await updateLeverage(session, { asset, leverage, isCross }, { expiresAfter: Date.now() + ACTION_WINDOW_MS });
}

export async function transferAccountUSDC(mode: LiveMode, provider: Provider, owner: Address, amount: string, toPerp: boolean) {
  const wallet = createWalletClient({ account: owner, transport: custom(provider, { retryCount: 0 }) });
  await usdClassTransfer({ transport: transports[mode], wallet }, { amount, toPerp });
}

export function fetchSpotPrices(mode: LiveMode, signal: AbortSignal) {
  return spotMetaAndAssetCtxs({ transport: transports[mode] }, signal);
}

export function fetchLeverage(mode: LiveMode, user: Address, coin: string, signal: AbortSignal) {
  return activeAssetData({ transport: transports[mode] }, { user, coin }, signal);
}

export async function fetchTradeFees(mode: LiveMode, user: Address, signal: AbortSignal): Promise<TradeFees> {
  const fees = await userFees({ transport: transports[mode] }, { user }, signal);
  const discount = 1 - Number(fees.activeReferralDiscount);
  const maker = Number(fees.userAddRate);
  return { taker: String(Number(fees.userCrossRate) * discount), maker: String(maker > 0 ? maker * discount : maker) };
}

export function fetchOrderStatus(mode: LiveMode, user: Address, id: Address | number, signal: AbortSignal) {
  return orderStatus({ transport: transports[mode] }, { user, oid: id }, signal);
}

export function fetchFundingBalances(mode: LiveMode, user: Address, signal: AbortSignal) {
  return spotClearinghouseState({ transport: transports[mode] }, { user }, signal);
}

export function fetchAccountAbstraction(mode: LiveMode, user: Address, signal: AbortSignal): Promise<AccountAbstraction> {
  return userAbstraction({ transport: transports[mode] }, { user }, signal);
}

export function fetchPortfolioHistory(mode: LiveMode, user: Address, signal: AbortSignal) {
  return portfolio({ transport: transports[mode] }, { user }, signal);
}

export function fetchFundsHistory(mode: LiveMode, user: Address, signal: AbortSignal) {
  return userNonFundingLedgerUpdates({ transport: transports[mode] }, { user, startTime: Date.now() - 30 * 86_400_000 }, signal);
}

export function definiteFailure(err: unknown): boolean {
  return err instanceof ApiRequestError || err instanceof ValidationError ||
    (err instanceof HttpRequestError && err.response?.status === 429);
}

export function serviceFeeRejected(err: unknown): boolean {
  return err instanceof ApiRequestError && /builder|approved fee/i.test(err.message);
}

function walletRejected(error: unknown): boolean {
  for (let depth = 0; error instanceof Error && depth < 6; depth++, error = error.cause) {
    if (('code' in error && error.code === 4001) || /denied|rejected( the)? (user )?request|user rejected/i.test(error.message)) return true;
  }
  return false;
}

export function tradeError(err: unknown, mode: Mode): string {
  if (err instanceof HttpRequestError && err.response?.status === 429) return '请求过于频繁，请稍后再试。';
  if (walletRejected(err)) return '钱包已取消签名。';
  const message = err instanceof Error ? err.message : '请求失败，请重试。';
  if (mode !== 'demo' && /not registered|does not exist|deposit before/i.test(message)) return mode === 'testnet'
    ? '交易账户可能尚无测试余额，或交易授权已失效。请核对账户余额。'
    : '交易账户可能尚未入金，或授权已失效。请核对主网账户余额并重新授权。';
  if (serviceFeeRejected(err)) return '服务费授权未通过，或收款账户暂不可用。请检查授权后重试。';
  if (/insufficient.*margin/i.test(message)) return '可用保证金不足，请调整委托数量。';
  if (/minimum.*(?:notional|value)|minTradeNtl|(?:order|trade).*at least.*\$/i.test(message)) return '低于 Hyperliquid 最低委托金额，请提高份额。';
  if (/invalid tick|divisible by tick|tickRejected/i.test(message)) return '价格精度未通过交易所校验，请调整报价。';
  if (/reduce only|reduce-only/i.test(message)) return '此委托无法减少当前仓位。';
  if (/liquidity|could not.*match/i.test(message)) return '滑点范围内没有足够的可成交数量。';
  if (err instanceof Error && err.constructor === Error && /[\p{Script=Han}]/u.test(message) &&
    !/hyperliquid|hypercore|https?:\/\//i.test(message)) return message;
  return '交易请求未通过，请核对账户或委托参数后重试。';
}
