// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import FundingDialog from './funding-dialog';
import { fundingRoutes, fundingWalletChain, getFundingQuote, submitFundingDeposit, submitFundingWithdrawal } from './funding';
import type { TransferIdentity } from './funding-tracking';

vi.mock('./funding', async importOriginal => ({
  ...await importOriginal<typeof import('./funding')>(),
  fundingWalletChain: vi.fn(async () => 421614),
  readFundingBalance: vi.fn(async () => '25'),
  getFundingQuote: vi.fn(),
  submitFundingDeposit: vi.fn(),
  submitFundingWithdrawal: vi.fn(),
  inspectDepositReceipt: vi.fn(async () => undefined),
}));

const owner = '0x1111111111111111111111111111111111111111';
const sourceTxHash = ('0x' + 'a'.repeat(64)) as Hex;
const coreNonce = '1760000000000';
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  localStorage.clear();
  localStorage.setItem('sprout:funds:testnet:' + owner, '[]');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function modal() {
  const element = document.querySelector<HTMLElement>('.sprout-funding-modal');
  expect(element).not.toBeNull();
  return element!;
}

async function click(label: string) {
  const button = [...modal().querySelectorAll('button')].find(item => item.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  expect(button?.disabled, label).toBe(false);
  await act(async () => { button!.click(); });
}

describe('funding dialog', () => {
  it.each([['testnet', 'deposit'], ['testnet', 'withdraw'], ['mainnet', 'deposit']] as const)(
    'shows progress and refreshes equity for %s %s', async (mode, direction) => {
    const deposit = direction === 'deposit';
    vi.mocked(fundingWalletChain).mockResolvedValue(fundingRoutes[mode].chain.id);
    let credited = false;
    let registered: TransferIdentity | undefined;
    const observed = () => ({
      ...registered, id: 'transfer-fixture', address: owner, mode,
      status: credited ? 'credited' : 'bridging',
      amount: '5', receivedAmount: credited ? '4.7' : undefined, createdAt: new Date().toISOString(),
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/v1/session') return Response.json({ mode, address: owner });
      if (url !== '/v1/funding/transfers') throw new Error('Unexpected request ' + url);
      if (options?.method === 'POST') {
        registered = JSON.parse(String(options.body)) as TransferIdentity;
        return Response.json(observed(), { status: 201 });
      }
      return Response.json({ items: registered ? [observed()] : [] });
    }));
    vi.mocked(getFundingQuote).mockResolvedValue({
      mode, direction, owner, chainId: fundingRoutes[mode].chain.id,
      amount: '5', netAmount: '4.7', fee: '0.3', maxFee: '0.3', expiresAt: Date.now() + 30000,
      feeBreakdown: { forwarding: '0.2', protocol: '0.1', activation: '0' },
      ...(deposit ? { minFinalityThreshold: 1000 } : { sourceDex: 'spot' as const, availableAmount: '25' }),
    });
    vi.mocked(submitFundingDeposit).mockImplementation(async (_, __, onAttempt) => {
      onAttempt({ authNonce: ('0x' + 'b'.repeat(64)) as Hex, validBefore: Date.now() + 180000, fromBlock: '100' });
      return sourceTxHash;
    });
    vi.mocked(submitFundingWithdrawal).mockImplementation(async (_, __, onSubmit) => { onSubmit(coreNonce); });
    const onBalanceChange = vi.fn();
    await act(async () => {
      root.render(<FundingDialog mode={mode} owner={owner} view={direction}
        availability={{ depositEnabled: true, withdrawEnabled: mode === 'testnet' }} getProvider={() => undefined}
        onClose={vi.fn()} onHistory={vi.fn()} onRefreshAvailability={vi.fn()} onBalanceChange={onBalanceChange} />);
    });
    const amount = modal().querySelector<HTMLInputElement>('#funding-amount')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(amount, '5');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('获取报价');
    expect(modal().textContent).toContain('预计到账');
    expect(modal().textContent).toContain('4.7 USDC');
    await click(deposit ? '签名并充值' : '签名并提现');
    expect(modal().querySelector('.funding-steps')).toBeTruthy();
    expect(modal().textContent).toContain('跨链处理中');
    expect(registered).toEqual(deposit ? { direction: 'deposit', sourceTxHash } : { direction: 'withdrawal', coreNonce });
    expect(onBalanceChange).not.toHaveBeenCalled();

    credited = true;
    await click('刷新进度');
    expect(modal().textContent).toContain('到账 4.7 USDC');
    expect(modal().querySelector('.funding-steps li:last-child')?.getAttribute('data-done')).toBe('true');
    expect(onBalanceChange).toHaveBeenCalledOnce();
  });

  it('keeps users in Sprout when mainnet deposits are paused and opens the form after configuration refresh', async () => {
    const refresh = vi.fn();
    async function render(enabled: boolean) {
      await act(async () => {
        root.render(<FundingDialog mode="mainnet" owner={owner} view="deposit"
          availability={{ depositEnabled: enabled, withdrawEnabled: false, depositStatus: enabled ? 'enabled' : 'paused' }} getProvider={() => undefined}
          onClose={vi.fn()} onHistory={vi.fn()} onRefreshAvailability={refresh} onBalanceChange={vi.fn()} />);
      });
    }
    await render(false);
    expect(modal().textContent).toContain('存入保证金当前未开放');
    expect(modal().textContent).toContain('站内充值已暂停');
    expect(modal().querySelector('#funding-amount')).toBeNull();
    expect(modal().querySelector('a[href*="hyperliquid.xyz"]')).toBeNull();
    await click('刷新配置');
    expect(refresh).toHaveBeenCalledOnce();
    await render(true);
    expect(modal().querySelector('#funding-amount')).toBeTruthy();
    expect(getFundingQuote).not.toHaveBeenCalled();
  });
});
