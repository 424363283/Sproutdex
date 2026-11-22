import { HttpTransport } from '@nktkas/hyperliquid';
import { ApiRequestError, sendToEvmWithData } from '@nktkas/hyperliquid/api/exchange';
import {
  concatHex, createPublicClient, createWalletClient, custom, erc20Abi, formatUnits, http, numberToHex,
  padHex, parseAbi, parseSignature, parseUnits, recoverTypedDataAddress, stringToHex, toHex,
  type EIP1193Provider, type Hex,
} from 'viem';
import { arbitrum, arbitrumSepolia } from 'viem/chains';
import type { Address, LiveMode } from './types';

export type FundingDirection = 'deposit' | 'withdraw';
export type FundingView = FundingDirection | 'history';
export type FundingAvailability = {
  depositEnabled: boolean;
  withdrawEnabled: boolean;
  depositStatus?: 'enabled' | 'awaiting_publication' | 'paused' | 'unavailable';
};
export type FundingProvider = (owner: Address) => EIP1193Provider | undefined;
export type FundingQuote = {
  mode: LiveMode;
  direction: FundingDirection;
  owner: Address;
  chainId: number;
  amount: string;
  netAmount: string;
  fee: string;
  maxFee: string;
  expiresAt: number;
  feeBreakdown: { forwarding: string; protocol: string; activation: string };
  sourceDex?: '' | 'spot';
  availableAmount?: string;
  minFinalityThreshold?: number;
};

// Pin both ends of the official Arbitrum CCTP route independently of application responses.
// https://developers.circle.com/cctp/references/hypercore-contract-addresses
// https://developers.circle.com/stablecoins/usdc-contract-addresses
export const fundingRoutes = {
  mainnet: {
    chain: arbitrum,
    token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    extension: '0xa95d9c1f655341597c94393fddc30cf3c08e4fce',
    forwarder: '0xb21d281dedb17ae5b501f6aa8256fe38c4e45757',
  },
  testnet: {
    chain: arbitrumSepolia,
    token: '0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d',
    extension: '0x8e4e3d0e95c1bec4f3ec7f69aa48473e0ab6eb8d',
    forwarder: '0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2',
  },
} as const;

export const fundingAddress = /^(?!0x0{40}$)0x[\da-f]{40}$/i;
export const fundingHash = /^0x[\da-f]{64}$/i;
const decimalUSDC = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/;
const authorizationAbi = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);
export const fundingDepositAbi = [{
  name: 'batchDepositForBurnWithAuth', type: 'function', stateMutability: 'nonpayable', outputs: [],
  inputs: [
    { name: 'receiveAuthorization', type: 'tuple', components: [
      { name: 'amount', type: 'uint256' }, { name: 'authValidAfter', type: 'uint256' }, { name: 'authValidBefore', type: 'uint256' },
      { name: 'authNonce', type: 'bytes32' }, { name: 'v', type: 'uint8' }, { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' },
    ] },
    { name: 'burnData', type: 'tuple', components: [
      { name: 'amount', type: 'uint256' }, { name: 'destinationDomain', type: 'uint32' }, { name: 'mintRecipient', type: 'bytes32' },
      { name: 'destinationCaller', type: 'bytes32' }, { name: 'maxFee', type: 'uint256' },
      { name: 'minFinalityThreshold', type: 'uint32' }, { name: 'hookData', type: 'bytes' },
    ] },
  ],
}] as const;
const receiveAuthorization = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export class FundingError extends Error {}

export function parseUSDC(value: string) {
  if (typeof value !== 'string' || !decimalUSDC.test(value)) throw new FundingError('请输入有效的 USDC 金额，最多 6 位小数。');
  return parseUnits(value, 6);
}

export function canonicalUSDC(value: string) {
  return formatUnits(parseUSDC(value), 6);
}

export function formatFundingLink(mode: LiveMode, hash: Hex) {
  const explorer = fundingRoutes[mode].chain.blockExplorers.default.url;
  return explorer + '/tx/' + hash;
}

export function encodeFundingHook(owner: Address) {
  if (!fundingAddress.test(owner)) throw new FundingError('无法确认收款钱包地址。');
  return concatHex([
    padHex(stringToHex('cctp-forward'), { size: 24, dir: 'right' }),
    numberToHex(0, { size: 4 }), numberToHex(24, { size: 4 }),
    owner, numberToHex(0, { size: 4 }),
  ]);
}

const quoteErrors: Record<string, string> = {
  invalid_amount: '请输入有效的 USDC 金额，最多 6 位小数。',
  invalid_owner: '无法确认收款钱包，请重新连接。',
  funding_disabled: '该网络的站内充提入口当前未开放。',
  not_in_pilot: '该钱包尚未加入主网充值灰度。',
  pilot_limit: '超出站内灰度单笔充值上限。',
  testnet_ineligible: '此地址不满足测试网充值资格，请使用已有主网账户状态且符合测试额度要求的专用钱包。',
  insufficient_available: '可用 USDC 不足，请调整金额。',
  fee_exceeds_amount: '金额需高于本次充提费用。',
  account_mode_unsupported: '暂时无法确认这个账户的可提现余额。',
  funding_unavailable: '当前无法核对费用或账户状态，请稍后再试。',
};

export function validateFundingQuote(value: unknown, mode: LiveMode, direction: FundingDirection, owner: Address, amount: string) {
  const q = value as Partial<FundingQuote> | null;
  if (!q || q.mode !== mode || q.direction !== direction || typeof q.owner !== 'string' || q.owner.toLowerCase() !== owner.toLowerCase() ||
    q.chainId !== fundingRoutes[mode].chain.id || !Number.isSafeInteger(q.expiresAt) || q.expiresAt! <= Date.now() ||
    !q.feeBreakdown || (direction === 'deposit' ? q.minFinalityThreshold !== 1000 : q.sourceDex !== '' && q.sourceDex !== 'spot')) {
    throw new FundingError('报价与当前钱包或网络不匹配，请重新获取。');
  }
  try {
    const gross = parseUSDC(q.amount!);
    const fee = parseUSDC(q.fee!);
    const maxFee = parseUSDC(q.maxFee!);
    const net = parseUSDC(q.netAmount!);
    const fees = parseUSDC(q.feeBreakdown.forwarding) + parseUSDC(q.feeBreakdown.protocol) + parseUSDC(q.feeBreakdown.activation);
    if (gross !== parseUSDC(amount) || gross <= fee || maxFee > fee || fees !== fee || net !== gross - fee ||
      (q.availableAmount !== undefined && parseUSDC(q.availableAmount) < gross)) throw new Error();
  } catch {
    throw new FundingError('费用与到账金额无法核对，请重新获取报价。');
  }
  return q as FundingQuote;
}

export function sameFundingTerms(previous: FundingQuote, next: FundingQuote) {
  return previous.owner === next.owner && previous.mode === next.mode && previous.direction === next.direction &&
    previous.chainId === next.chainId && previous.sourceDex === next.sourceDex &&
    previous.minFinalityThreshold === next.minFinalityThreshold &&
    (['amount', 'netAmount', 'fee', 'maxFee'] as const).every(field => parseUSDC(previous[field]) === parseUSDC(next[field])) &&
    (['forwarding', 'protocol', 'activation'] as const).every(field => parseUSDC(previous.feeBreakdown[field]) === parseUSDC(next.feeBreakdown[field]));
}

export async function getFundingQuote(mode: LiveMode, direction: FundingDirection, owner: Address, rawAmount: string, signal?: AbortSignal) {
  const amount = canonicalUSDC(rawAmount);
  if (amount === '0') throw new FundingError('请输入大于零的 USDC 金额。');
  const response = await fetch('/v1/funding/quote', {
    method: 'POST', signal: AbortSignal.any([AbortSignal.timeout(14_000), ...(signal ? [signal] : [])]),
    headers: { 'Content-Type': 'application/json', 'X-DEX-Mode': mode }, cache: 'no-store',
    body: JSON.stringify({ direction, owner, amount }),
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    const code = (body as { error?: string } | null)?.error;
    throw new FundingError((code && Object.hasOwn(quoteErrors, code) && quoteErrors[code]) || quoteErrors.funding_unavailable!);
  }
  return validateFundingQuote(body, mode, direction, owner, amount);
}

export async function readWithdrawableBalance(mode: LiveMode, owner: Address, signal: AbortSignal) {
  const query = new URLSearchParams({ owner });
  const response = await fetch('/v1/funding/withdrawable?' + query, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(14_000)]), cache: 'no-store', headers: { 'X-DEX-Mode': mode },
  });
  if (!response.ok) throw new FundingError('暂时无法读取可提余额。');
  const result = await response.json() as { mode?: string; owner?: string; availableAmount?: string };
  if (result.mode !== mode || result.owner?.toLowerCase() !== owner.toLowerCase() || result.availableAmount === undefined) {
    throw new FundingError('可提余额与当前钱包或网络不匹配。');
  }
  return canonicalUSDC(result.availableAmount);
}

export function walletDeclined(error: unknown): boolean {
  for (let i = 0; error instanceof Error && i < 8; i++, error = error.cause) {
    if (('code' in error && error.code === 4001) || /user rejected|user denied|request rejected/i.test(error.message)) return true;
  }
  return false;
}

export async function checkFundingWallet(getProvider: FundingProvider, owner: Address, mode: LiveMode, expected?: EIP1193Provider) {
  const provider = getProvider(owner);
  if (!provider || (expected && provider !== expected)) throw new FundingError('钱包连接已变更，请重新确认。');
  const [accounts, chainId] = await Promise.all([
    provider.request({ method: 'eth_accounts' }),
    provider.request({ method: 'eth_chainId' }),
  ]);
  if (getProvider(owner) !== provider || accounts[0]?.toLowerCase() !== owner.toLowerCase()) {
    throw new FundingError('钱包地址已变更，请重新确认。');
  }
  if (Number(chainId) !== fundingRoutes[mode].chain.id) throw new FundingError('请先切换到指定的 Arbitrum 网络。');
  return provider;
}

export async function fundingWalletChain(getProvider: FundingProvider, owner: Address) {
  const provider = getProvider(owner);
  if (!provider) throw new FundingError('钱包连接已变更，请重新确认。');
  return Number(await provider.request({ method: 'eth_chainId' }));
}

export async function switchFundingChain(getProvider: FundingProvider, owner: Address, mode: LiveMode) {
  const provider = getProvider(owner);
  if (!provider) throw new FundingError('钱包连接已变更，请重新确认。');
  const chain = fundingRoutes[mode].chain;
  const wallet = createWalletClient({ account: owner, chain, transport: custom(provider, { retryCount: 0 }) });
  try {
    await wallet.switchChain({ id: chain.id });
  } catch (error) {
    let unknownChain = false;
    for (let depth = 0; error instanceof Error && depth < 8; depth++, error = error.cause) {
      if ('code' in error && error.code === 4902) { unknownChain = true; break; }
    }
    if (!unknownChain) throw error;
    await wallet.addChain({ chain });
    await wallet.switchChain({ id: chain.id });
  }
  await checkFundingWallet(getProvider, owner, mode, provider);
}

export function fundingPublicClient(mode: LiveMode) {
  return createPublicClient({ chain: fundingRoutes[mode].chain, transport: http(undefined, { retryCount: 0, timeout: 8000 }) });
}

export async function readFundingBalance(mode: LiveMode, owner: Address) {
  const balance = await fundingPublicClient(mode).readContract({
    address: fundingRoutes[mode].token, abi: erc20Abi, functionName: 'balanceOf', args: [owner],
  });
  return formatUnits(balance, 6);
}

async function refreshTerms(quote: FundingQuote) {
  if (quote.expiresAt <= Date.now()) throw new FundingError('报价已过期，请获取新报价后重新确认。');
  const latest = await getFundingQuote(quote.mode, quote.direction, quote.owner, quote.amount);
  if (!sameFundingTerms(quote, latest)) throw new FundingError('费用或账户状态已更新，请获取新报价后重新确认。');
  return latest;
}

export type DepositAttempt = { authNonce: Hex; validBefore: number; fromBlock: string };

export async function submitFundingDeposit(quote: FundingQuote, getProvider: FundingProvider, onAttempt: (attempt: DepositAttempt) => void) {
  validateFundingQuote(quote, quote.mode, 'deposit', quote.owner, quote.amount);
  const { mode, owner } = quote;
  const route = fundingRoutes[mode];
  const provider = await checkFundingWallet(getProvider, owner, mode);
  const wallet = createWalletClient({ account: owner, chain: route.chain, transport: custom(provider, { retryCount: 0 }) });
  const publicClient = fundingPublicClient(mode);
  const [block, balance, eth] = await Promise.all([
    publicClient.getBlock(),
    publicClient.readContract({ address: route.token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    publicClient.getBalance({ address: owner }),
  ]);
  const amount = parseUSDC(quote.amount);
  if (balance < amount) throw new FundingError('钱包中的原生 USDC 余额不足。');
  if (eth === 0n) throw new FundingError('该钱包没有可支付网络 Gas 的 ETH。');
  await checkFundingWallet(getProvider, owner, mode, provider);
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const validAfter = block.timestamp > 15n ? block.timestamp - 15n : 0n;
  const validBefore = Number(block.timestamp + 180n);
  const typed = {
    domain: { name: 'USD Coin', version: '2', chainId: route.chain.id, verifyingContract: route.token },
    types: receiveAuthorization, primaryType: 'ReceiveWithAuthorization',
    message: { from: owner, to: route.extension, value: amount, validAfter, validBefore: BigInt(validBefore), nonce },
  } as const;
  const signature = await wallet.signTypedData(typed);
  if ((await recoverTypedDataAddress({ ...typed, signature })).toLowerCase() !== owner.toLowerCase()) {
    throw new FundingError('签名与当前钱包地址不一致。');
  }
  const latest = await refreshTerms(quote);
  const { r, s, yParity } = parseSignature(signature);
  const forwarder = padHex(route.forwarder, { size: 32 });
  const { request } = await publicClient.simulateContract({
    address: route.extension, abi: fundingDepositAbi, functionName: 'batchDepositForBurnWithAuth', account: owner,
    args: [
      { amount, authValidAfter: validAfter, authValidBefore: BigInt(validBefore), authNonce: nonce, v: yParity + 27, r, s },
      { amount, destinationDomain: 19, mintRecipient: forwarder, destinationCaller: forwarder, maxFee: parseUSDC(latest.maxFee),
        minFinalityThreshold: 1000, hookData: encodeFundingHook(owner) },
    ],
  });
  await checkFundingWallet(getProvider, owner, mode, provider);
  if (latest.expiresAt <= Date.now()) throw new FundingError('报价已过期，请获取新报价后重新确认。');
  onAttempt({ authNonce: nonce, validBefore, fromBlock: block.number.toString() });
  return wallet.writeContract(request);
}

export async function inspectDepositAttempt(mode: LiveMode, owner: Address, attempt: DepositAttempt) {
  const client = fundingPublicClient(mode);
  const token = fundingRoutes[mode].token;
  const block = await client.getBlock({ blockTag: 'finalized' });
  const consumed = await client.readContract({
    address: token, abi: authorizationAbi, functionName: 'authorizationState', args: [owner, attempt.authNonce], blockNumber: block.number,
  });
  if (!consumed) return block.timestamp >= BigInt(attempt.validBefore) ? { expired: true } : {};
  const logs = await client.getContractEvents({
    address: token, abi: authorizationAbi, eventName: 'AuthorizationUsed',
    args: { authorizer: owner, nonce: attempt.authNonce }, fromBlock: BigInt(attempt.fromBlock), toBlock: block.number,
  });
  return { hash: logs[0]?.transactionHash };
}

export async function inspectDepositReceipt(mode: LiveMode, owner: Address, hash: Hex) {
  const client = fundingPublicClient(mode);
  const [transaction, receipt, finalized] = await Promise.all([
    client.getTransaction({ hash }), client.getTransactionReceipt({ hash }), client.getBlock({ blockTag: 'finalized' }),
  ]);
  if (transaction.from.toLowerCase() !== owner.toLowerCase() ||
    transaction.to?.toLowerCase() !== fundingRoutes[mode].extension || receipt.blockNumber > finalized.number) return;
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (block.hash !== receipt.blockHash) return;
  return receipt.status;
}

export async function submitFundingWithdrawal(quote: FundingQuote, getProvider: FundingProvider, onSubmit: (nonce: string) => void,
  onRejected: (nonce: string) => void) {
  validateFundingQuote(quote, quote.mode, 'withdraw', quote.owner, quote.amount);
  const { mode, owner } = quote;
  const provider = await checkFundingWallet(getProvider, owner, mode);
  const route = fundingRoutes[mode];
  const wallet = createWalletClient({ account: owner, chain: route.chain, transport: custom(provider, { retryCount: 0 }) });
  const upstream = new HttpTransport({ isTestnet: mode === 'testnet', timeout: 8000, fetchOptions: { redirect: 'error' } });
  let submission: string | undefined;
  try {
    const response = await sendToEvmWithData({
      wallet,
      transport: {
        isTestnet: upstream.isTestnet,
        async request<T>(endpoint: 'info' | 'exchange', payload: unknown, signal?: AbortSignal) {
          const body = payload as { nonce?: number };
          if (endpoint !== 'exchange' || submission || !Number.isSafeInteger(body.nonce)) throw new FundingError('无法安全识别提现交易。');
          await refreshTerms(quote);
          await checkFundingWallet(getProvider, owner, mode, provider);
          submission = String(body.nonce);
          onSubmit(submission);
          return upstream.request<T>(endpoint, payload, signal);
        },
      },
    }, {
      token: 'USDC', amount: quote.amount, sourceDex: quote.sourceDex!, destinationRecipient: owner, addressEncoding: 'hex',
      destinationChainId: 3, gasLimit: 200_000, data: '0x',
    });
    if (response.status !== 'ok' || response.response?.type !== 'default') {
      throw new FundingError('提现回执暂不可核实。');
    }
  } catch (error) {
    if (submission && error instanceof ApiRequestError) onRejected(submission);
    throw error;
  }
}
