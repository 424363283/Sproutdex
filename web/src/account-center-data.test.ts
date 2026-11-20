import type { SpotClearinghouseStateResponse, UserNonFundingLedgerUpdatesResponse } from '@nktkas/hyperliquid/api/info';
import { expect, it } from 'vitest';
import { assetText, fundingRows, fundsHistoryRows } from './account-center-data';

it('does not treat balance minus holds as available unified margin', () => {
  const state: SpotClearinghouseStateResponse = {
    balances: [
      { coin: 'HYPE', token: 150, total: '7', hold: '1', entryNtl: '0' },
      { coin: 'USDC', token: 0, total: '100.125', hold: '0.05', entryNtl: '0' },
    ],
    tokenToAvailableAfterMaintenance: [[0, '42.5']],
  };
  const rows = fundingRows(state, 'unifiedAccount');
  expect(rows.map(({ coin, available }) => [coin, available])).toEqual([['USDC', '42.5'], ['HYPE', undefined]]);
  expect(fundingRows({ balances: state.balances }, 'disabled')[0]?.available).toBe('100.075');
  expect(assetText('0')).toBe('0');
  expect(assetText()).toBe('—');
});

it('labels Hyperliquid internal transfers with their destination and keeps the asset denomination', () => {
  const hash = '0x' + '1'.repeat(64) as `0x${string}`;
  const entries: UserNonFundingLedgerUpdatesResponse = [
    { hash, time: 1, delta: { type: 'accountClassTransfer', usdc: '25.75', toPerp: false } },
    { hash, time: 2, delta: { type: 'accountClassTransfer', usdc: '2', toPerp: true } },
    { hash, time: 3, delta: { type: 'rewardsClaim', amount: '0.15', token: 'HYPE' } },
  ];
  expect(fundsHistoryRows(entries).map(({ label, value, coin }) => [label, value, coin])).toEqual([
    ['奖励领取', '0.15', 'HYPE'], ['划入合约', '2', 'USDC'], ['划入现货', '25.75', 'USDC'],
  ]);
});
