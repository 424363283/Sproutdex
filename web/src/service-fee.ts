import { useEffect, useState } from 'react';
import Decimal from 'decimal.js';
import type { FundingAvailability } from './funding';
import { pollWhenVisible } from './market';
import type { Mode, ServiceFee } from './types';

export const serviceFeePercent = (fee: ServiceFee) => new Decimal(fee.rateTenthsBps).div(1000).toFixed() + '%';
export const serviceFeeAmount = (notional: Decimal, fee: ServiceFee) => notional.mul(fee.rateTenthsBps).div(100_000);

type TradingConfig = { mode: Mode; fee: ServiceFee | null | undefined; funding?: FundingAvailability; announcement?: string };

export function useTradingConfig(mode: Mode, refresh = 0) {
  const [config, setConfig] = useState<TradingConfig>();
  useEffect(() => {
    if (mode === 'demo') return;
    return pollWhenVisible(async signal => {
      try {
        const response = await fetch('/v1/trading-config', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { 'X-DEX-Mode': mode },
          cache: 'no-store',
        });
        if (!response.ok) throw new Error('Trading configuration unavailable');
        const { mode: network, serviceFee, funding, announcement } = await response.json() as {
          mode?: Mode; serviceFee?: ServiceFee | null; funding?: FundingAvailability; announcement?: string;
        };
        if (network !== mode) throw new Error('Invalid trading configuration');
        const fee = serviceFee === null ? null : serviceFee && /^0x(?!0{40}$)[0-9a-f]{40}$/i.test(serviceFee.recipient) &&
          Number.isInteger(serviceFee.rateTenthsBps) && serviceFee.rateTenthsBps >= 1 && serviceFee.rateTenthsBps <= 100 ? serviceFee : undefined;
        const features = funding && typeof funding.depositEnabled === 'boolean' && typeof funding.withdrawEnabled === 'boolean' ? funding : undefined;
        const bulletin = typeof announcement === 'string' ? announcement.slice(0, 500) : undefined;
        if (!signal.aborted) setConfig(previous => ({
          mode, fee: previous?.mode === mode && previous.fee && fee && previous.fee.recipient === fee.recipient &&
            previous.fee.rateTenthsBps === fee.rateTenthsBps ? previous.fee : fee,
          funding: features, announcement: bulletin,
        }));
        return 60_000;
      } catch {
        if (!signal.aborted) setConfig(undefined);
        return 5000;
      }
    });
  }, [mode, refresh]);
  return config?.mode === mode ? config : mode === 'demo' ? { mode, fee: null } : undefined;
}
