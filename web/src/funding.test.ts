import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, getAddress, padHex, type EIP1193Provider, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  checkFundingWallet, encodeFundingHook, fundingDepositAbi, fundingRoutes, parseUSDC, sameFundingTerms,
  submitFundingDeposit, submitFundingWithdrawal, validateFundingQuote, type FundingQuote,
} from './funding';

const account = privateKeyToAccount('0x0000000000000000000000000000000000000000000000000000000000000001');
const owner = account.address.toLowerCase() as typeof account.address;

const quote = (fields: Partial<FundingQuote> = {}): FundingQuote => ({
  mode: 'testnet', direction: 'deposit', owner, chainId: fundingRoutes.testnet.chain.id,
  amount: '3', netAmount: '2.8', fee: '0.2', maxFee: '0.2', expiresAt: Date.now() + 60_000, minFinalityThreshold: 1000,
  feeBreakdown: { forwarding: '0.2', protocol: '0', activation: '0' },
  ...fields,
});

afterEach(() => vi.unstubAllGlobals());

describe('funding quote and routing', () => {
  it('accepts exact USDC amounts and rejects precision loss or unsupported notation', () => {
    expect(parseUSDC('1.000001')).toBe(1000001n);
    for (const invalid of ['0.0000001', '1e9', '-1', 'NaN', Infinity as unknown as string]) {
      expect(() => parseUSDC(invalid)).toThrow();
    }
  });

  it('pins the chain, owner, amount, fee cap, and exact fee breakdown', () => {
    const baseline = quote();
    expect(validateFundingQuote(baseline, 'testnet', 'deposit', owner, '3.000')).toStrictEqual(baseline);
    for (const invalid of [
      quote({ chainId: fundingRoutes.mainnet.chain.id }), quote({ owner: fundingRoutes.testnet.forwarder }),
      quote({ amount: '2' }), quote({ maxFee: '0.201' }), quote({ netAmount: '2.79' }),
      quote({ feeBreakdown: { forwarding: '0.3', protocol: '0', activation: '0' } }),
      quote({ expiresAt: Date.now() - 1 }), quote({ minFinalityThreshold: 2000 }),
    ]) expect(() => validateFundingQuote(invalid, 'testnet', 'deposit', owner, '3')).toThrow();
    expect(sameFundingTerms(baseline, quote({ fee: '0.20' }))).toBe(true);
    expect(sameFundingTerms(baseline, quote({ fee: '0.21' }))).toBe(false);
  });

  it('encodes the same owner and native perp DEX in the Circle forwarding hook', () => {
    const hook = encodeFundingHook(owner);
    expect(hook.slice(0, 50)).toBe('0x636374702d666f7277617264000000000000000000000000');
    expect(hook.slice(50, 66)).toBe('0000000000000018');
    expect(getAddress('0x' + hook.slice(66, 106))).toBe(account.address);
    expect(hook.slice(106)).toBe('00000000');
  });

  it('checks the actual wallet owner and network before signing', async () => {
    const provider = { request: async ({ method }: { method: string }) => method === 'eth_accounts' ? [owner] : '0xa4b1' } as EIP1193Provider;
    await expect(checkFundingWallet(() => provider, owner, 'testnet')).rejects.toThrow('指定的 Arbitrum');
    await expect(checkFundingWallet(() => provider, fundingRoutes.mainnet.forwarder, 'mainnet')).rejects.toThrow('地址已变更');
    await expect(checkFundingWallet(() => provider, owner, 'mainnet')).resolves.toBe(provider);
  });
});

describe('wallet-signed withdrawal', () => {
  function mockWallet(onSign?: () => void) {
    let active: string = owner;
    return {
      provider: { request: async ({ method, params }: { method: string; params?: string[] }) => {
        if (method === 'eth_accounts') return [active];
        if (method === 'eth_chainId') return '0x66eee';
        expect(method).toBe('eth_signTypedData_v4');
        expect(params?.[0]?.toLowerCase()).toBe(owner);
        const typed = JSON.parse(params![1]!);
        expect(typed.message).toMatchObject({
          hyperliquidChain: 'Testnet', destinationRecipient: owner, destinationChainId: 3, sourceDex: 'spot', amount: '3',
        });
        onSign?.();
        return account.signTypedData(typed);
      } } as EIP1193Provider,
      changeAddress: () => { active = fundingRoutes.testnet.forwarder; },
    };
  }

  it('records the signed upstream nonce before sending once', async () => {
    const current = quote({ direction: 'withdraw', sourceDex: 'spot', availableAmount: '10' });
    const wallet = mockWallet();
    const onSubmit = vi.fn();
    const onRejected = vi.fn();
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      if (String(url).endsWith('/v1/funding/quote')) return Response.json(current);
      expect(String(url)).toBe('https://api.hyperliquid-testnet.xyz/exchange');
      const { action, nonce } = JSON.parse(String(init.body));
      expect(onSubmit).toHaveBeenCalledWith(String(nonce));
      expect(action).toMatchObject({
        type: 'sendToEvmWithData', destinationRecipient: owner, destinationChainId: 3, addressEncoding: 'hex', nonce,
      });
      return Response.json({ status: 'ok', response: { type: 'default' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await submitFundingWithdrawal(current, () => wallet.provider, onSubmit, onRejected);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onRejected).not.toHaveBeenCalled();
  });

  it('stops submission if the active wallet changes during signing', async () => {
    const current = quote({ direction: 'withdraw', sourceDex: 'spot', availableAmount: '10' });
    const wallet = mockWallet(() => wallet.changeAddress());
    const onSubmit = vi.fn();
    const fetchMock = vi.fn(async (url: URL) => {
      expect(String(url)).toBe('/v1/funding/quote');
      return Response.json(current);
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(submitFundingWithdrawal(current, () => wallet.provider, onSubmit, vi.fn())).rejects.toThrow('地址已变更');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('wallet-broadcast deposit', () => {
  it('simulates and sends exactly one burn with the pinned token and same-wallet route', async () => {
    const testnet = fundingRoutes.testnet;
    const current = quote();
    const onAttempt = vi.fn();
    const onWire = vi.fn();
    const hash = '0x' + '4a'.repeat(32);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
      if (String(url).endsWith('/v1/funding/quote')) return Response.json(current);
      expect(String(url)).toBe(testnet.chain.rpcUrls.default.http[0]);
      const { id, method, params } = JSON.parse(String(init.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'eth_getBlockByNumber') {
        return reply({ number: '0xabc', hash, timestamp: '0x694eaac0', transactions: [] });
      }
      if (method === 'eth_getBalance') return reply('0xabcd');
      expect(method).toBe('eth_call');
      const target = params[0].to.toLowerCase();
      if (target === testnet.token) return reply('0x' + (9_000_000).toString(16).padStart(64, '0'));
      expect(target).toBe(testnet.extension);
      const decoded = decodeFunctionData({ abi: fundingDepositAbi, data: params[0].data });
      expect(decoded.args?.[1].hookData.toLowerCase()).toBe(encodeFundingHook(owner).toLowerCase());
      return reply('0x');
    }));
    const provider = { request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_accounts') return [owner];
      if (method === 'eth_chainId') return '0x66eee';
      if (method === 'eth_signTypedData_v4') {
        expect(params?.[0]).toBe(owner);
        const typed = JSON.parse(params![1] as string);
        expect(typed).toMatchObject({ domain: { verifyingContract: testnet.token, chainId: 421614 },
          message: { from: owner, to: testnet.extension, value: '3000000' }, primaryType: 'ReceiveWithAuthorization' });
        return account.signTypedData(typed);
      }
      expect(method).toBe('eth_sendTransaction');
      onWire();
      expect(onAttempt).toHaveBeenCalledTimes(1);
      const tx = params?.[0] as { to: string; from: string; data: Hex };
      expect(tx.to.toLowerCase()).toBe(testnet.extension);
      expect(tx.from.toLowerCase()).toBe(owner);
      const decoded = decodeFunctionData({ abi: fundingDepositAbi, data: tx.data });
      expect(decoded.args?.[1]).toMatchObject({ amount: 3_000_000n, destinationDomain: 19, mintRecipient: padHex(testnet.forwarder, { size: 32 }),
        destinationCaller: padHex(testnet.forwarder, { size: 32 }), maxFee: 200_000n, minFinalityThreshold: 1000 });
      return hash;
    } } as EIP1193Provider;
    await expect(submitFundingDeposit(current, () => provider, onAttempt)).resolves.toBe(hash);
    expect(onWire).toHaveBeenCalledTimes(1);
  });
});
