import { useEffect, useState } from 'react';
import { EventRequestError } from './event-contracts-api';
import type { FundingProvider } from './funding';
import type { Address, LiveMode } from './types';
import { matchesWalletSession, verifyWalletSession, walletSessionChange, walletSessionRequest } from './wallet-session';

export function useEventWalletSession(mode: LiveMode, owner?: Address) {
  const [verified, setVerified] = useState<boolean>();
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
  return [verified, setVerified] as const;
}

export function verifyEventWallet(mode: LiveMode, address: Address, getProvider: FundingProvider) {
  return verifyWalletSession(mode, address, mode === 'mainnet' ? 42161 : 421614, async expected => {
    const provider = getProvider(address);
    if (!provider || (expected && expected !== provider)) throw new Error('钱包连接已变化，请重新验证。');
    const found = await provider.request({ method: 'eth_accounts' });
    if (found[0]?.toLowerCase() !== address.toLowerCase() || getProvider(address) !== provider) {
      throw new Error('钱包地址已变化，请重新验证。');
    }
    return provider;
  });
}

export function walletNeedsVerification(error: unknown) {
  return error instanceof EventRequestError && (error.status === 401 || error.code === 'event_wallet_changed');
}
