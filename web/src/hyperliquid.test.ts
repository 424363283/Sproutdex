import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpTransport } from '@nktkas/hyperliquid';
import { privateKeyToAccount } from 'viem/accounts';
import { authorizeServiceFee, definiteFailure, fetchOrderStatus, readServiceFeeApproval, sendOrder, signIn, type Provider } from './hyperliquid';
import type { OrderIntent, ServiceFee } from './types';

const wallet = privateKeyToAccount('0x0000000000000000000000000000000000000000000000000000000000000001');
const nonce = 1700000000000;
const session = { wallet, transport: new HttpTransport({ isTestnet: true }), nonceManager: () => nonce };
const intent: OrderIntent = { asset: 3, symbol: 'BTC', side: 'buy', price: '63000', size: '0.001', reduceOnly: false, tif: 'Gtc', cloid: '0x01010101010101010101010101010101' };
const serviceFee: ServiceFee = { recipient: '0x1111111111111111111111111111111111111111', rateTenthsBps: 10 };
afterEach(() => vi.unstubAllGlobals());

describe('live network routing', () => {
  it.each([
    ['mainnet', 'Mainnet', 'https://api.hyperliquid.xyz', '0xa4b1'],
    ['testnet', 'Testnet', 'https://api.hyperliquid-testnet.xyz', '0x66eee'],
  ] as const)('signs and reconciles on %s', async (mode, signedNetwork, baseURL, chainId) => {
    const provider = { request: async ({ method, params }: { method: string; params?: string[] }) => {
      if (method === 'eth_chainId') return chainId;
      if (method === 'eth_accounts') return [wallet.address];
      expect(method).toBe('eth_signTypedData_v4');
      expect(params?.[0]?.toLowerCase()).toBe(wallet.address.toLowerCase());
      const typedData = JSON.parse(params![1]!);
      expect(typedData.message.hyperliquidChain).toBe(signedNetwork);
      expect(Number(typedData.domain.chainId)).toBe(Number(chainId));
      return wallet.signTypedData(typedData);
    } } as Provider;
    const mock = vi.fn(async (url: URL, init: RequestInit) => {
      const { action, type } = JSON.parse(String(init.body));
      if (action?.type === 'approveAgent') {
        expect(String(url)).toBe(baseURL + '/exchange');
        expect(action).toMatchObject({ hyperliquidChain: signedNetwork, signatureChainId: chainId });
        return Response.json({ status: 'ok', response: { type: 'default' } });
      }
      if (action?.type === 'order') {
        expect(String(url)).toBe(baseURL + '/exchange');
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 940 } }] } } });
      }
      expect(type).toBe('orderStatus');
      expect(String(url)).toBe(baseURL + '/info');
      return Response.json({ status: 'unknownOid' });
    });
    vi.stubGlobal('fetch', mock);
    const authorized = await signIn(mode, provider, wallet.address);
    expect(authorized.transport.isTestnet).toBe(mode === 'testnet');
    await expect(sendOrder(authorized, intent, Date.now() + 15000)).resolves.toEqual({ kind: 'resting', oid: 940 });
    await expect(fetchOrderStatus(mode, wallet.address, intent.cloid, new AbortController().signal)).resolves.toEqual({ status: 'unknownOid' });
    expect(mock).toHaveBeenCalledTimes(3);
  });
});

describe('testnet wire transport', () => {
  it('submits one signed order to the testnet exchange with its client ID and expiry', async () => {
    const mock = vi.fn(async (url: URL, init: RequestInit) => {
      expect(String(url)).toBe('https://api.hyperliquid-testnet.xyz/exchange');
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ nonce, expiresAfter: nonce + 15_000, action: { type: 'order', grouping: 'na',
        orders: [{ a: 3, b: true, p: '63000', s: '0.001', c: intent.cloid, t: { limit: { tif: 'Gtc' } } }] } });
      expect(body.action).not.toHaveProperty('builder');
      expect(body.signature).toMatchObject({ r: expect.stringMatching(/^0x[0-9a-f]+$/), s: expect.stringMatching(/^0x[0-9a-f]+$/), v: expect.any(Number) });
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 940 } }] } } });
    });
    vi.stubGlobal('fetch', mock);
    await expect(sendOrder(session, intent, nonce + 15_000)).resolves.toEqual({ kind: 'resting', oid: 940 });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('submits grouped reduce-only triggers and keeps the accepted parent when a child is rejected', async () => {
    const child = { kind: 'sl', triggerPrice: '60000', price: '54000', cloid: '0x02020202020202020202020202020202' } as const;
    const mock = vi.fn(async (_url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.action).toMatchObject({ grouping: 'normalTpsl', builder: { b: serviceFee.recipient, f: 10 }, orders: [
        { a: 3, b: true, r: false, c: intent.cloid, t: { limit: { tif: 'Gtc' } } },
        { a: 3, b: false, r: true, p: child.price, s: intent.size, c: child.cloid,
          t: { trigger: { tpsl: 'sl', triggerPx: child.triggerPrice, isMarket: true } } },
      ] });
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [
        { resting: { oid: 941 } }, { error: 'BadTriggerPx' },
      ] } } });
    });
    vi.stubGlobal('fetch', mock);
    await expect(sendOrder(session, { ...intent, protection: [child] }, nonce + 15_000, serviceFee))
      .resolves.toEqual({ kind: 'resting', oid: 941, protectionIssue: true });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('uses the owner wallet for fee approval and reads the exact cap in tenths of a basis point', async () => {
    const provider = { request: async ({ method, params }: { method: string; params?: string[] }) => {
      if (method === 'eth_chainId') return '0x66eee';
      if (method === 'eth_accounts') return [wallet.address];
      expect(method).toBe('eth_signTypedData_v4');
      expect(params?.[0]?.toLowerCase()).toBe(wallet.address.toLowerCase());
      const typedData = JSON.parse(params![1]!);
      expect(typedData.message).toMatchObject({ maxFeeRate: '0.01%', builder: serviceFee.recipient, hyperliquidChain: 'Testnet' });
      return wallet.signTypedData(typedData);
    } } as Provider;
    const mock = vi.fn(async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (String(url).endsWith('/exchange')) {
        expect(body.action).toMatchObject({ type: 'approveBuilderFee', maxFeeRate: '0.01%', builder: serviceFee.recipient });
        return Response.json({ status: 'ok', response: { type: 'default' } });
      }
      expect(body).toMatchObject({ type: 'maxBuilderFee', user: wallet.address.toLowerCase(), builder: serviceFee.recipient });
      return Response.json(10);
    });
    vi.stubGlobal('fetch', mock);
    await authorizeServiceFee('testnet', provider, wallet.address, serviceFee);
    await expect(readServiceFeeApproval('testnet', wallet.address, serviceFee.recipient)).resolves.toBe(10);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('distinguishes the rate limit from an unknown transport outcome without resending', async () => {
    const mock = vi.fn().mockRejectedValueOnce(new TypeError('connection dropped')).mockResolvedValueOnce(new Response('429', { status: 429 }));
    vi.stubGlobal('fetch', mock);
    await sendOrder(session, intent, nonce + 15_000).then(() => { throw new Error('unexpected success'); }, err => expect(definiteFailure(err)).toBe(false));
    expect(mock).toHaveBeenCalledTimes(1);
    await sendOrder(session, intent, nonce + 15_000).then(() => { throw new Error('unexpected success'); }, err => expect(definiteFailure(err)).toBe(true));
    expect(mock).toHaveBeenCalledTimes(2);
  });
});
