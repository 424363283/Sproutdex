import { useEffect, useState } from 'react';
import { EventRequestError } from './event-contracts-api';
import type { FundingProvider } from './funding';
import { pollWhenVisible } from './market';
import type { Address, LiveMode } from './types';
import { matchesWalletSession, verifyWalletSession, walletSessionChange, walletSessionRequest } from './wallet-session';

export function useEventWalletSession(mode: LiveMode, owner?: Address) {
  const [verified, setVerified] = useState<boolean>();
  useEffect(() => {
    if (!owner) return;
    const address = owner;
    let stop: (() => void) | undefined;
    function check() {
      stop?.();
      stop = pollWhenVisible(async signal => {
        const response = await walletSessionRequest('/v1/session', signal);
        if (response.status === 401) {
          if (!signal.aborted) setVerified(false);
        } else if (response.ok) {
          const valid = matchesWalletSession(await response.json(), mode, address);
          if (!signal.aborted) setVerified(valid);
        } else {
          return 5000;
        }
        return 60_000;
      });
    }
    check();
    window.addEventListener(walletSessionChange, check);
    return () => {
      stop?.();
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
