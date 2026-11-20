import { createWalletClient, custom, type EIP1193Provider } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import type { Address, LiveMode } from './types';

export const walletSessionChange = 'sprout:wallet-session';
export class WalletSessionError extends Error {}

export function walletSessionRequest(path: string, signal?: AbortSignal, data?: object) {
  return fetch(path, {
    credentials: 'same-origin', cache: 'no-store',
    signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    ...(data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
  });
}

export function matchesWalletSession(session: unknown, mode: LiveMode, owner: Address) {
  const identity = session as { mode?: string; address?: string } | null;
  return identity?.mode === mode && typeof identity.address === 'string' && identity.address.toLowerCase() === owner.toLowerCase();
}

export async function verifyWalletSession(
  mode: LiveMode, owner: Address, chainId: number,
  activeProvider: (expected?: EIP1193Provider) => Promise<EIP1193Provider>,
) {
  const provider = await activeProvider();
  const result = await walletSessionRequest('/v1/session/challenge', undefined, { address: owner, mode });
  if (!result.ok) throw new WalletSessionError('暂时无法验证钱包，请稍后再试。');
  const { message } = await result.json() as { message?: string };
  if (typeof message !== 'string') throw new WalletSessionError('钱包验证请求无效。');
  const parsed = parseSiweMessage(message);
  if (parsed.domain !== location.host || parsed.uri !== location.origin || parsed.chainId !== chainId ||
    parsed.address?.toLowerCase() !== owner.toLowerCase() || parsed.version !== '1' || !parsed.nonce ||
    !parsed.expirationTime || parsed.expirationTime.getTime() <= Date.now() || parsed.resources?.length ||
    (parsed.notBefore && parsed.notBefore.getTime() > Date.now())) throw new WalletSessionError('钱包验证请求与当前站点或网络不一致。');
  await activeProvider(provider);
  const wallet = createWalletClient({ account: owner, transport: custom(provider, { retryCount: 0 }) });
  const signature = await wallet.signMessage({ message });
  await activeProvider(provider);
  const verified = await walletSessionRequest('/v1/session/verify', undefined, { message, signature });
  if (!verified.ok || !matchesWalletSession(await verified.json(), mode, owner)) throw new WalletSessionError('钱包验证未通过，请重试。');
  await activeProvider(provider);
  window.dispatchEvent(new Event(walletSessionChange));
}
