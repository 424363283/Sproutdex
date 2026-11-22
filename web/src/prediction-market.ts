import type { OutcomeMetaResponse, OutcomeTemplatesResponse, SettledOutcomeResponse, SpotClearinghouseStateResponse } from '@nktkas/hyperliquid/api/info';
import Decimal from 'decimal.js';
import type { AccountAbstraction } from './hyperliquid';
import { makeCloid } from './order';
import type { Book, OrderIntent, Side } from './types';

export type OutcomeSide = 0 | 1;
type Outcome = OutcomeMetaResponse['outcomes'][number] & { venue?: string };
type Question = OutcomeMetaResponse['questions'][number];
export type MarketTitle = {
  title: string;
  rule: string;
  category: string;
  source?: string;
  starts?: number;
  deadline?: number;
  deadlineLabel?: string;
};
export type PredictionMarket = MarketTitle & {
  id: number;
  sides: [string, string];
  quote: string;
  publisher: string;
  question?: Question;
  fallback: boolean;
};
export type PredictionGroup = MarketTitle & {
  market: PredictionMarket;
  options: PredictionMarket[];
};
export type PredictionDraft = { direction: Side; tif: 'Gtc' | 'Ioc'; price: string; quantity: string };
export const defaultPredictionDraft: PredictionDraft = { direction: 'buy', tif: 'Gtc', price: '', quantity: '' };

const assetBase = 100_000_000;
export const predictionBookMaxAge = 12_000;
const categories: Record<string, string> = {
  price: '价格', sports: '体育', economics: '经济', macro: '经济', politics: '政治', technology: '科技', culture: '文化',
};
const predictionDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });

export function predictionKey(value: string | null | undefined) {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(assetBase + id * 10 + 1) ? id : undefined;
}

export function predictionAsset(id: number, side: OutcomeSide) {
  const encoding = id * 10 + side;
  return { assetId: assetBase + encoding, coin: '#' + encoding, token: '+' + encoding };
}

export function predictionLink(id: number, side?: OutcomeSide) {
  return '/predictions?outcome=' + id + (side === 1 ? '&side=1' : '');
}

export function parsePredictionCoin(coin: string): { id: number; side: OutcomeSide } | undefined {
  const match = /^[#+](0|[1-9]\d*)$/.exec(coin);
  if (!match) return undefined;
  const encoding = Number(match[1]);
  if (!Number.isSafeInteger(assetBase + encoding)) return undefined;
  const side = encoding % 10;
  return side === 0 || side === 1 ? { id: Math.floor(encoding / 10), side } : undefined;
}

export function predictionTimestamp(value?: string) {
  const match = /^(\d{4})(\d{2})(\d{2})(?:-(\d{2})(\d{2}))?$/.exec(value ?? '');
  if (!match) return undefined;
  const iso = match[1] + '-' + match[2] + '-' + match[3] + 'T' + (match[4] ?? '23') + ':' + (match[5] ?? '59') + ':00.000Z';
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso ? date.getTime() : undefined;
}

export function predictionTime(time: number) {
  return predictionDate.format(time);
}

function metadataPairs(description: string) {
  const fields = new Map<string, string>();
  for (const pair of description.split('|')) {
    const index = pair.indexOf(':');
    if (index > 0) fields.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return fields;
}

export function predictionTitle(spec: { name: string; description: string }, templates: OutcomeTemplatesResponse,
  parentFields?: Map<string, string>): MarketTitle {
  const fields = new Map([...(parentFields ?? []), ...metadataPairs(spec.description)]);
  const templateId = spec.name.startsWith('template:') ? spec.name.slice(9) : undefined;
  const template = templates.find(item => item.id === templateId);
  const resolutionLimit = predictionTimestamp(fields.get('resolutionDeadline') ?? fields.get('decisionDeadline') ?? fields.get('deadline'));
  const deadline = resolutionLimit ?? predictionTimestamp(fields.get('time') ?? fields.get('expiry'));
  const deadlineLabel = resolutionLimit === undefined ? '结算时点' : '裁决截止';
  const starts = predictionTimestamp(fields.get('scheduledStart') ?? fields.get('scheduledDecision'));
  if (template) {
    const values = new Map(template.keywords.map(([key, type]) => {
      const value = fields.get(key);
      const date = type === 'dateTime' || type === 'date' ? predictionTimestamp(value) : undefined;
      return [key, date === undefined ? value : predictionTime(date) + '（北京时间）'];
    }));
    const expand = (value: string) => value.replace(/\{([^{}]+)\}/g, (placeholder, key: string) => values.get(key) ?? fields.get(key) ?? placeholder);
    const [body, templateMetadata = ''] = template.description.split(/\s+metadata=/, 2);
    const category = metadataPairs(templateMetadata).get('category') ?? (templateId?.startsWith('sports') ? 'sports' : '');
    return { title: expand(template.name), rule: expand(body ?? ''), category: categories[category] ?? (category || '其他'), source: fields.get('officialSource'), starts, deadline, deadlineLabel };
  }
  const underlying = fields.get('underlying');
  const kind = fields.get('class');
  if (underlying && kind === 'priceBinary') {
    const threshold = fields.get('targetPrice');
    return { title: underlying + ' 到期标记价格 ≥ ' + (threshold ?? '目标价'),
      rule: '以到期前后两笔 HyperCore 标记价格按时间线性插值得到结算价。达到或超过目标价时，「是」兑付。', category: '价格', source: 'HyperCore 标记价格', deadline, deadlineLabel };
  }
  if (underlying && kind === 'priceBucket') {
    const thresholds = fields.get('priceThresholds');
    return { title: underlying + ' 到期价格区间', rule: '以到期前后两笔 HyperCore 标记价格按时间线性插值得到结算价。区间阈值为 ' + (thresholds ?? '官方规则所列数值') + '。', category: '价格', source: 'HyperCore 标记价格', deadline, deadlineLabel };
  }
  return { title: templateId ?? spec.name, rule: spec.description, category: '其他', source: fields.get('officialSource'), starts, deadline, deadlineLabel };
}

export function toPredictionMarket(outcome: Outcome, templates: OutcomeTemplatesResponse, question?: Question, parentDescription?: string): PredictionMarket {
  const parent = metadataPairs(question?.description ?? parentDescription ?? '');
  const details = predictionTitle(outcome, templates, parent);
  const fallback = question?.fallbackOutcome === outcome.outcome || outcome.name === 'template fallback';
  const threshold = question && metadataPairs(question.description).get('priceThresholds')?.split(',');
  const bucket = question?.namedOutcomes.indexOf(outcome.outcome);
  const bucketTitles = threshold?.length === 2 ? ['低于 ' + threshold[0], threshold[0] + ' 至低于 ' + threshold[1], '至少 ' + threshold[1]] : undefined;
  const fields = new Map([...parent, ...metadataPairs(outcome.description)]);
  const sides = [0, 1].map(index => {
    const side = outcome.sideSpecs[index]?.name?.replace(/^template:/, '').replace(/\{([^{}]+)\}/g, (_match, key: string) => fields.get(key) ?? '');
    return side?.toLowerCase() === 'yes' ? '是' : side?.toLowerCase() === 'no' ? '否' : side || '选项 ' + (index + 1);
  }) as [string, string];
  return { ...details, title: fallback ? '其他结果' : (bucket === undefined ? undefined : bucketTitles?.[bucket]) ?? details.title,
    id: outcome.outcome, sides, quote: outcome.quoteToken, publisher: outcome.venue ?? outcome.deployer ?? 'Hyperliquid',
    question, fallback };
}

export function predictionCatalog(meta: OutcomeMetaResponse | undefined, templates: OutcomeTemplatesResponse) {
  const byId = new Map<number, PredictionMarket>();
  const groups: PredictionGroup[] = [];
  const outcomes = new Map(meta?.outcomes.map(outcome => [outcome.outcome, outcome]));
  for (const question of meta?.questions ?? []) {
    const options = [...question.namedOutcomes, question.fallbackOutcome].flatMap(id => {
      const spec = outcomes.get(id);
      if (!spec) return [];
      outcomes.delete(id);
      const market = toPredictionMarket(spec, templates, question);
      byId.set(id, market);
      return [market];
    });
    const market = options.find(option => !option.fallback) ?? options[0];
    if (market) groups.push({ ...predictionTitle(question, templates), market, options });
  }
  for (const spec of outcomes.values()) {
    const market = toPredictionMarket(spec, templates);
    byId.set(market.id, market);
    if (!market.fallback) groups.push({ ...market, market, options: [market] });
  }
  return { byId, groups };
}

export function predictionAvailable(spot: SpotClearinghouseStateResponse | undefined, coin: string, mode?: AccountAbstraction) {
  if (!spot || !mode) return undefined;
  const balance = spot.balances.find(item => item.coin === coin);
  if (!balance) return '0';
  const available = Decimal.max(0, new Decimal(balance.total).minus(balance.hold));
  if (mode === 'disabled' || mode === 'dexAbstraction' || !('token' in balance)) return available.toFixed();
  const reported = spot.tokenToAvailableAfterMaintenance?.find(([id]) => id === balance.token)?.[1];
  return reported === undefined ? available.isZero() ? '0' : undefined : Decimal.max(0, reported).toFixed();
}

export function predictionAmount(text: string) {
  const value = text.trim();
  return /^\d{0,12}(?:\.\d{1,5})?$/.test(value) && value.length > 0 && new Decimal(value).gt(0) ? new Decimal(value) : undefined;
}

export function predictionOrderValues(draft: PredictionDraft) {
  const price = predictionAmount(draft.price);
  const size = predictionAmount(draft.quantity);
  return price?.lt(1) && size ? { price, size, notional: price.mul(size) } : undefined;
}

export function makePredictionIntent(market: PredictionMarket, side: OutcomeSide, draft: PredictionDraft,
  available: string | undefined, book: Book | null = null, now = Date.now()): OrderIntent {
  if (market.fallback || !market.quote) throw new Error('该结果当前仅供查看。');
  const values = predictionOrderValues(draft);
  if (!values) throw new Error('请填写有效价格和份额。价格须大于 0 且小于 1，最多 5 位小数。');
  if (available === undefined) throw new Error('可用余额暂未同步，请稍后重试。');
  const { price, size, notional } = values;
  if ((draft.direction === 'buy' ? notional : size).gt(available)) throw new Error('可用余额不足，请调整数量。');
  const { assetId, coin } = predictionAsset(market.id, side);
  if (draft.tif === 'Ioc') {
    if (book?.coin !== coin || Math.abs(now - book.time) > predictionBookMaxAge) throw new Error('盘口已过期，请刷新后重试。');
    const best = book.levels[draft.direction === 'buy' ? 1 : 0][0];
    if (!best || (draft.direction === 'buy' ? price.lt(best.px) : price.gt(best.px))) throw new Error('保护价格范围内暂无可成交报价。');
  }
  return { symbol: coin, asset: assetId, side: draft.direction, price: price.toFixed(), size: size.toFixed(),
    tif: draft.tif, reduceOnly: false, cloid: makeCloid() };
}

export function predictionPayout(result: NonNullable<SettledOutcomeResponse>) {
  const ratio = Number(result.settleFraction);
  if (!result.settleFraction || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) return undefined;
  return [new Decimal(result.settleFraction).toFixed(), new Decimal(1).minus(result.settleFraction).toFixed()] as const;
}
