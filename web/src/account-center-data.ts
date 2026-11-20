import { useEffect, useState } from 'react';
import type { SpotClearinghouseStateResponse, UserNonFundingLedgerUpdatesResponse } from '@nktkas/hyperliquid/api/info';
import Decimal from 'decimal.js';
import type { AccountAbstraction } from './hyperliquid';
import { pollWhenVisible } from './market';
import type { Address, LiveMode, Mode } from './types';

type ReadAccount<T> = (mode: LiveMode, owner: Address, signal: AbortSignal) => Promise<T>;

export function useAccountInfo<T>(mode: Mode, owner: Address | undefined, read: ReadAccount<T>, interval: number, refresh: number) {
  const id = owner ? mode + '/' + owner : undefined;
  const [resource, setResource] = useState<{ id: string; data?: T; failed?: true }>();
  useEffect(() => {
    if (mode === 'demo' || !id || !owner) return;
    return pollWhenVisible(async signal => {
      try {
        const data = await read(mode, owner, signal);
        if (!signal.aborted) setResource({ id, data });
        return interval;
      } catch {
        if (!signal.aborted) setResource(previous => ({ id, data: previous?.id === id ? previous.data : undefined, failed: true }));
        return 15_000;
      }
    });
  }, [mode, owner, id, read, interval, refresh]);
  const current = id && resource?.id === id ? resource : undefined;
  return { data: current?.data, failed: Boolean(current?.failed), loading: Boolean(id && !current) };
}

export const accountModeLabels: Record<AccountAbstraction, string> = {
  disabled: '独立保证金', default: '默认账户', unifiedAccount: '统一账户', portfolioMargin: '组合保证金',
  dexAbstraction: '旧版 DEX 抽象',
};

export function fundingRows(state: SpotClearinghouseStateResponse | undefined, mode: AccountAbstraction | undefined) {
  if (!state) return [];
  const availableByToken = new Map(state.tokenToAvailableAfterMaintenance);
  return state.balances.filter(balance => Number(balance.total) !== 0 || Number(balance.hold) !== 0).map(balance => {
    const token = 'token' in balance ? balance.token : balance.coin;
    const reported = typeof token === 'number' ? availableByToken.get(token) : undefined;
    const available = reported ?? (mode === 'disabled' ? Decimal.max(0, new Decimal(balance.total).minus(balance.hold)).toFixed() : undefined);
    return { key: token, coin: balance.coin, total: balance.total, hold: balance.hold, available };
  }).sort((left, right) => Number(right.key === 0) - Number(left.key === 0) || left.coin.localeCompare(right.coin));
}

const transferLabels = {
  deposit: '充值', withdraw: '提现', accountClassTransfer: '账户划转', internalTransfer: '内部转账',
  subAccountTransfer: '子账户划转', spotTransfer: '现货转账', send: '资产转账', rewardsClaim: '奖励领取',
} as const;

export function fundsHistoryRows(updates: UserNonFundingLedgerUpdatesResponse | undefined) {
  return (updates ?? []).flatMap(({ time, hash, delta }, index) => {
    if (!Object.hasOwn(transferLabels, delta.type)) return [];
    const label = delta.type === 'accountClassTransfer' ? (delta.toPerp ? '划入合约' : '划入现货')
      : transferLabels[delta.type as keyof typeof transferLabels];
    const value = 'usdc' in delta ? delta.usdc : 'amount' in delta ? delta.amount : undefined;
    const coin = 'token' in delta ? delta.token.split(':')[0] : 'USDC';
    return [{ id: hash + '/' + time + '/' + index, time, label, value, coin }];
  }).sort((left, right) => right.time - left.time);
}

export function assetText(value?: string) {
  if (!value?.trim() || !Number.isFinite(Number(value))) return '—';
  const [whole, fraction] = new Decimal(value).toDecimalPlaces(8).toFixed().split('.');
  return whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
}
