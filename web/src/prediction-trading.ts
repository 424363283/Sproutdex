import type { UserOutcomeParameters } from '@nktkas/hyperliquid/api/exchange';
import { l2Book, outcomeMeta } from '@nktkas/hyperliquid/api/info';
import type { SpotClearinghouseStateResponse } from '@nktkas/hyperliquid/api/info';
import Decimal from 'decimal.js';
import { fetchAccountAbstraction, fetchFundingBalances, mainnetInfo, type AccountAbstraction } from './hyperliquid';
import { makePredictionIntent, predictionAmount, predictionAsset, predictionAvailable, type OutcomeSide, type PredictionDraft, type PredictionMarket } from './prediction-market';
import type { Address } from './types';

async function latestMarket(owner: Address, market: PredictionMarket, signal: AbortSignal) {
  const [metadata, spot, accountMode] = await Promise.all([
    outcomeMeta(mainnetInfo, signal), fetchFundingBalances('mainnet', owner, signal), fetchAccountAbstraction('mainnet', owner, signal),
  ]);
  const outcome = metadata.outcomes.find(item => item.outcome === market.id);
  if (!outcome || outcome.quoteToken !== market.quote || outcome.sideSpecs.length !== 2 ||
    metadata.questions.some(question => question.fallbackOutcome === market.id || question.settledNamedOutcomes.includes(market.id))) {
    throw new Error('市场状态已变化，请刷新后核对。');
  }
  return { spot, accountMode, question: metadata.questions.find(item => item.question === market.question?.question) };
}

export async function preparePredictionOrder(owner: Address, market: PredictionMarket, side: OutcomeSide, draft: PredictionDraft) {
  const signal = AbortSignal.timeout(8000);
  const asset = predictionAsset(market.id, side);
  const [current, book] = await Promise.all([
    latestMarket(owner, market, signal),
    draft.tif === 'Ioc' ? l2Book(mainnetInfo, { coin: asset.coin }, signal) : null,
  ]);
  const coin = draft.direction === 'buy' ? market.quote : asset.token;
  return makePredictionIntent(market, side, draft, predictionAvailable(current.spot, coin, current.accountMode), book);
}

export type ConversionKind = 'splitOutcome' | 'mergeOutcome' | 'mergeQuestion' | 'negateOutcome';
export const conversionLabels: Record<ConversionKind, string> = {
  splitOutcome: '拆分计价资产', mergeOutcome: '合并双边份额', mergeQuestion: '合并整题份额', negateOutcome: '转换「否」份额',
};
type Conversion = { action: UserOutcomeParameters; from: string; to: string; maximum?: string };

export function predictionConversion(kind: ConversionKind, market: PredictionMarket, amount: string,
  spot?: SpotClearinghouseStateResponse, mode?: AccountAbstraction): Conversion | undefined {
  const question = market.question;
  const outcomes = question ? [...question.namedOutcomes, question.fallbackOutcome] : [];
  const yes = (id: number) => predictionAsset(id, 0).token;
  const no = predictionAsset(market.id, 1).token;
  const label = (index: OutcomeSide) => market.sides[index] + '份额';
  const value = predictionAmount(amount)?.toFixed() ?? '';
  let action: UserOutcomeParameters;
  let inputs: string[];
  let from: string;
  let to: string;
  if (kind === 'splitOutcome') {
    action = { splitOutcome: { outcome: market.id, amount: value } };
    inputs = [market.quote];
    from = (value || '—') + ' ' + market.quote;
    to = label(0) + '和' + label(1) + '，各 ' + (value || '—') + ' 份';
  } else if (kind === 'mergeOutcome') {
    action = { mergeOutcome: { outcome: market.id, amount: value } };
    inputs = [yes(market.id), no];
    from = label(0) + '和' + label(1) + '，各 ' + (value || '—') + ' 份';
    to = (value || '—') + ' ' + market.quote;
  } else {
    if (!question || question.settledNamedOutcomes.length > 0) return undefined;
    if (kind === 'mergeQuestion') {
      action = { mergeQuestion: { question: question.question, amount: value } };
      inputs = outcomes.map(yes);
      from = '全题每项「是」份额（含备用结果），各 ' + (value || '—') + ' 份';
      to = (value || '—') + ' ' + market.quote;
    } else {
      action = { negateOutcome: { question: question.question, outcome: market.id, amount: value } };
      inputs = [no];
      from = (value || '—') + ' 份' + label(1);
      to = '其余 ' + (outcomes.length - 1) + ' 项的「是」份额，各 ' + (value || '—') + ' 份';
    }
  }
  const balances = inputs.map(coin => predictionAvailable(spot, coin, mode));
  const maximum = balances.some(balance => balance === undefined) ? undefined : Decimal.min(...balances as string[]).toFixed();
  return { action, from, to, maximum };
}

export async function preparePredictionConversion(owner: Address, market: PredictionMarket, kind: ConversionKind, amount: string) {
  const { spot, accountMode, question } = await latestMarket(owner, market, AbortSignal.timeout(8000));
  if (market.question && (!question || question.fallbackOutcome !== market.question.fallbackOutcome ||
    question.namedOutcomes.join(',') !== market.question.namedOutcomes.join(','))) {
    throw new Error('题目选项已更新，请重新核对资产转换。');
  }
  const preview = predictionConversion(kind, { ...market, question }, amount, spot, accountMode);
  const value = predictionAmount(amount);
  if (!value || preview?.maximum === undefined || value.gt(preview.maximum)) throw new Error('可用余额不足或尚未同步。');
  return preview.action;
}
