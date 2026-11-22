import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEventHandler } from 'react';
import { Alert, Button, ConfigProvider, Input, Segmented, theme, type ThemeConfig } from 'antd';
import {
  Activity, ArrowDown, ArrowLeft, ArrowUpRight, BookOpen, ChartNoAxesCombined, Clock3, Cpu, Landmark, Layers3,
  ListOrdered, Search, Trophy, Wallet,
} from 'lucide-react';
import type { CandleSnapshotResponse, SettledOutcomeResponse } from '@nktkas/hyperliquid/api/info';
import type { TradeDesk } from './desk';
import { AccountTransfer } from './account-equity';
import { assetText } from './account-center-data';
import { usePredictionFeed, usePredictionQuote, usePredictionSettlement } from './prediction-feed';
import {
  defaultPredictionDraft, predictionAsset, predictionAvailable, predictionBookMaxAge, predictionCatalog, predictionKey,
  predictionLink, predictionOrderValues, predictionPayout, predictionTime, predictionTitle, toPredictionMarket,
  type MarketTitle, type OutcomeSide, type PredictionDraft, type PredictionGroup, type PredictionMarket,
} from './prediction-market';
import { preparePredictionOrder } from './prediction-trading';
import { PredictionActivity, PredictionConversions } from './prediction-activity';
import { ServiceFeeDialog } from './service-fee-dialog';
import { serviceFeeAmount, serviceFeePercent } from './service-fee';
import type { Book } from './types';
import './predictions.css';

type Props = {
  desk: TradeDesk;
  search: string;
  followPageLink: MouseEventHandler<HTMLElement>;
  onConnect: () => void;
  onDeposit: () => void;
  tradingEnabled: boolean;
};
type CatalogFilters = { term: string; category: string; limit: number };
const marketPageSize = 24;
const predictionTheme: ThemeConfig = {
  inherit: false,
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: '#147c53', colorSuccess: '#147c53', colorLink: '#116541', colorError: '#ac3f50',
    colorBgBase: '#fff', colorBgLayout: '#f5f6f2', colorText: '#1c3329', colorTextSecondary: '#566c60',
    colorBorder: '#d5e2d8', fontFamily: 'var(--ui-font)', borderRadius: 8,
  },
};

export default function Predictions(props: Props) {
  const { desk, search, followPageLink, onConnect, tradingEnabled } = props;
  const [filters, setFilters] = useState<CatalogFilters>({ term: '', category: '全部', limit: marketPageSize });
  const feed = usePredictionFeed();
  const catalog = useMemo(() => predictionCatalog(feed.meta, feed.templates), [feed.meta, feed.templates]);
  const query = new URLSearchParams(search);
  const id = predictionKey(query.get('outcome'));
  const side = query.get('side') === '1' ? 1 : 0;
  const market = id === undefined ? undefined : catalog.byId.get(id);
  const settlement = usePredictionSettlement(market ? undefined : id);
  const group = market && catalog.groups.find(candidate => candidate.market.id === market.id ||
    (market.question && candidate.market.question?.question === market.question.question));
  const marketCoin = market && !market.fallback ? predictionAsset(market.id, side).coin : undefined;
  const quote = usePredictionQuote(feed.transport, marketCoin);

  useEffect(() => {
    if (!tradingEnabled) return;
    const refresh = () => { if (!document.hidden) desk.refreshWalletBalances(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [desk.refreshWalletBalances, tradingEnabled]);

  return <ConfigProvider theme={predictionTheme}><main className="prediction-page">
    {!tradingEnabled && <Alert className="prediction-preview-note" type="info" showIcon title="当前可浏览主网行情，钱包交易在站点主网模式开放。" />}
    {id === undefined ? <MarketList groups={catalog.groups} prices={feed.mids} loading={!feed.meta && !feed.failed} failed={feed.failed}
      onRefresh={feed.refresh} followPageLink={followPageLink} filters={filters} setFilters={setFilters} /> : <>
      <a className="prediction-back" href="/predictions" onClick={followPageLink}><ArrowLeft size={15} />全部市场</a>
      {market ? <MarketDetail key={market.id + '/' + side} market={market} group={group} side={side}
        quote={quote} feedFailed={feed.failed} prices={feed.mids} {...props} />
        : settlement?.data ? <SettlementDetail result={settlement.data} templates={feed.templates} />
        : <section className="prediction-panel prediction-empty" role="status">
          {settlement?.failed ? '结算信息暂时无法读取，正在重试。' : settlement?.data === null && feed.meta
            ? '该市场暂无可用记录。' : '正在读取市场状态…'}
        </section>}
    </>}
    {tradingEnabled && <PredictionActivity desk={desk} markets={catalog.byId} onConnect={onConnect} followPageLink={followPageLink} />}
  </main></ConfigProvider>;
}

const categoryIcons: Record<string, typeof Layers3> = {
  体育: Trophy, 价格: ChartNoAxesCombined, 经济: Landmark, 政治: Landmark, 科技: Cpu, 文化: BookOpen,
};
const chartTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai',
});
const chartInset = { left: 4, right: 47 };

function MarketIcon({ category }: { category: string }) {
  const Icon = categoryIcons[category] ?? Layers3;
  return <span className="prediction-market-icon" data-category={category} aria-hidden="true"><Icon size={21} strokeWidth={1.7} /></span>;
}

function marketQuotes(group: PredictionGroup, prices: Record<string, string>) {
  const { market } = group;
  const selections = market.question
    ? group.options.filter(option => !option.fallback).map(option => ({ id: option.id, side: 0 as const, label: option.title }))
    : market.sides.map((label, index) => ({ id: market.id, side: index as OutcomeSide, label }));
  return selections.map(option => ({ ...option, price: prices[predictionAsset(option.id, option.side).coin] }));
}

function MarketCard({ group, prices, followPageLink }: {
  group: PredictionGroup; prices: Record<string, string>; followPageLink: Props['followPageLink'];
}) {
  const { market } = group;
  const quotes = marketQuotes(group, prices);
  return <article className="prediction-panel prediction-card">
    <div className="prediction-card-heading">
      <MarketIcon category={group.category} />
      <div>
        <span className="prediction-card-meta">{group.category}</span>
        <span className="prediction-card-unit">{market.quote} / 份</span>
      </div>
      <ArrowUpRight className="prediction-card-arrow" size={17} aria-hidden="true" />
    </div>
    <h2><a className="prediction-card-link" href={predictionLink(market.id)} onClick={followPageLink}>{group.title}</a></h2>
    {quotes.length > 0 && <div className="prediction-card-pricing">
      <div className="prediction-card-quotes">
        {quotes.slice(0, 3).map(option => <a key={option.id + '/' + option.side} href={predictionLink(option.id, option.side)}
          onClick={followPageLink} className="prediction-card-quote"
          style={{ '--quote-fill': Math.max(0, Math.min(1, Number(option.price) || 0)) * 100 + '%' } as CSSProperties}>
          <span title={option.label}>{option.label}</span><i aria-hidden="true" /><strong>{assetText(option.price)}</strong>
        </a>)}
      </div>
    </div>}
    <div className="prediction-card-footer">
      <span><Clock3 size={13} />{group.deadline === undefined ? '按市场规则结算' : group.deadlineLabel + ' ' + predictionTime(group.deadline)}</span>
      {quotes.length > 3 && <span>全部 {quotes.length} 个结果</span>}
    </div>
  </article>;
}

function leadingQuote(group: PredictionGroup, prices: Record<string, string>) {
  return marketQuotes(group, prices).filter(option => option.price !== undefined)
    .sort((a, b) => Number(b.price) - Number(a.price))[0];
}

function MarketSpotlight({ group, groups, prices, followPageLink }: {
  group: PredictionGroup; groups: PredictionGroup[]; prices: Record<string, string>; followPageLink: Props['followPageLink'];
}) {
  const quote = leadingQuote(group, prices);
  const seen = new Set([group.category]);
  const overview = [];
  for (const item of groups) {
    if (seen.has(item.category)) continue;
    const option = leadingQuote(item, prices);
    if (!option) continue;
    seen.add(item.category);
    overview.push({ group: item, option });
    if (overview.length === 2) break;
  }

  return <div className="prediction-spotlight" data-overview={overview.length > 0}>
    <a className="prediction-featured" href={quote ? predictionLink(quote.id, quote.side) : predictionLink(group.market.id)} onClick={followPageLink}>
      <div className="prediction-featured-heading">
        <MarketIcon category={group.category} /><span>焦点市场 <i /> {group.category}</span>
      </div>
      <h2>{group.title}</h2>
      {quote && <div className="prediction-featured-price">
        <span>{quote.label}<small>每份报价</small></span>
        <strong>{assetText(quote.price)} <small>{group.market.quote}</small></strong>
      </div>}
      <span className="prediction-featured-action">查看市场 <ArrowUpRight size={16} /></span>
    </a>
    {overview.length > 0 && <aside className="prediction-overview">
      <h2>市场速览</h2>
      {overview.map(({ group: item, option }) => <a key={item.market.id} className="prediction-overview-link"
        href={predictionLink(option.id, option.side)} onClick={followPageLink}>
        <div><MarketIcon category={item.category} /><span>{item.category}</span><ArrowUpRight size={14} /></div>
        <h3>{item.title}</h3>
        <p><span title={option.label}>{option.label}</span><strong>{assetText(option.price)} <small>{item.market.quote} / 份</small></strong></p>
      </a>)}
    </aside>}
  </div>;
}

function MarketList({ groups, prices, loading, failed, onRefresh, followPageLink, filters, setFilters }: {
  groups: PredictionGroup[]; prices: Record<string, string>; loading: boolean; failed: boolean;
  onRefresh: () => void; followPageLink: Props['followPageLink'];
  filters: CatalogFilters; setFilters: (value: CatalogFilters) => void;
}) {
  const { term: filter, category, limit } = filters;
  const categories = useMemo(() => ['全部', ...new Set(groups.map(group => group.category))], [groups]);
  const term = filter.trim().toLowerCase();
  const markets = useMemo(() => groups.filter(group => (category === '全部' || group.category === category) &&
    (!term || [group.title, group.market.publisher, ...group.options.flatMap(option => [option.title, ...option.sides])]
      .some(text => text.toLowerCase().includes(term)))), [groups, category, term]);
  const featured = groups.find(group => marketQuotes(group, prices).some(option => option.price)) ?? groups[0];
  return <>
    <header className="prediction-list-header">
      <div>
        <h1>预测市场</h1>
        <span className="prediction-network"><i />Hyperliquid 主网</span>
      </div>
      <Input aria-label="搜索市场" prefix={<Search size={17} />} value={filter} allowClear placeholder="搜索题目、结果或发布方"
        onChange={event => setFilters({ ...filters, term: event.target.value, limit: marketPageSize })} />
    </header>
    {featured && !term && category === '全部' && <MarketSpotlight group={featured} groups={groups} prices={prices} followPageLink={followPageLink} />}
    <section className="prediction-catalog" aria-labelledby="prediction-markets">
      <div className="prediction-catalog-header">
        <div className="prediction-categories" aria-label="市场分类">
          {categories.map(value => <button key={value} type="button" aria-pressed={category === value}
            onClick={() => setFilters({ ...filters, category: value, limit: marketPageSize })}>{value === '全部' ? '全部市场' : value}</button>)}
        </div>
        <h2 id="prediction-markets" className="sr-only">市场列表</h2>
        {!loading && groups.length > 0 && <span>{markets.length} 个市场</span>}
      </div>
      {failed && <Alert type="warning" title="市场目录暂时无法刷新" action={<Button onClick={onRefresh}>重试</Button>} />}
      {loading ? <div className="prediction-cards" role="status" aria-label="正在读取主网市场">
        {[0, 1, 2].map(key => <div key={key} className="prediction-panel prediction-skeleton" aria-hidden="true"><i /><i /><i /><i /></div>)}
      </div> : !failed && markets.length === 0 && <div className="prediction-panel prediction-empty prediction-catalog-empty" role="status">
        <Search size={25} /><p>{term ? '没有匹配的市场' : '当前分类暂无可交易市场'}</p>
        {term && <Button onClick={() => setFilters({ ...filters, term: '', limit: marketPageSize })}>清空搜索</Button>}
      </div>}
      {markets.length > 0 && <div className="prediction-cards">
        {markets.slice(0, limit).map(group => <MarketCard key={group.market.id} group={group} prices={prices} followPageLink={followPageLink} />)}
      </div>}
      {limit < markets.length && <div className="prediction-more">
        <Button onClick={() => setFilters({ ...filters, limit: limit + marketPageSize })}>加载更多</Button>
      </div>}
    </section>
  </>;
}

function MarketDetail({ market, group, side, quote, feedFailed, prices, desk, onConnect, onDeposit, followPageLink, tradingEnabled }: Props & {
  market: PredictionMarket; group?: PredictionGroup; side: OutcomeSide; quote: ReturnType<typeof usePredictionQuote>;
  feedFailed: boolean; prices: Record<string, string>;
}) {
  const [draft, setDraft] = useState(defaultPredictionDraft);
  const [transfer, setTransfer] = useState(false);
  const [fresh, setFresh] = useState(() => Date.now());
  const symbol = predictionAsset(market.id, side);
  const ready = !feedFailed && !quote.failed && quote.book && Math.abs(quote.book.time - fresh) <= predictionBookMaxAge;
  const quoteIndex = draft.direction === 'buy' ? 1 : 0;
  const top = quote.book?.levels[quoteIndex][0]?.px;
  useEffect(() => {
    const timer = setInterval(() => setFresh(Date.now()), 2500);
    return () => clearInterval(timer);
  }, []);
  const showQuote = (price: string) => setDraft(old => ({ ...old, price }));
  const info = group ?? market;
  const canTrade = tradingEnabled && !market.fallback;
  return <>
    <header className="prediction-panel prediction-detail-header">
      <div className="prediction-detail-heading">
        <MarketIcon category={info.category} />
        <div>
          <span className="prediction-network"><i />Hyperliquid 主网 · {market.publisher}</span>
          <h1>{info.title}</h1>
          <MarketDates info={info} />
        </div>
      </div>
      {market.question && <div className="prediction-options prediction-question-options" aria-label="题目选项">
        {group?.options.map(option => <a key={option.id} aria-current={option.id === market.id ? 'true' : undefined}
          href={predictionLink(option.id)} onClick={followPageLink}>{option.title}</a>)}
        {market.question.settledNamedOutcomes.map(id => <a key={id} href={predictionLink(id)} onClick={followPageLink}>已结算结果 #{id}</a>)}
      </div>}
    </header>
    <div className="prediction-detail-grid" data-trading={canTrade}>
      {!market.fallback && <section className="prediction-panel prediction-chart">
        <header><h2><Activity size={17} />份额价格</h2><span className="prediction-chart-period">近 24 小时</span></header>
        <div className="prediction-options prediction-side-options" aria-label="结果方向">
          {market.sides.map((label, index) => <a key={index} data-side={index}
            href={predictionLink(market.id, index as OutcomeSide)} onClick={followPageLink} aria-current={side === index ? 'true' : undefined}>
            <span>{label}</span><strong>{assetText(prices[predictionAsset(market.id, index as OutcomeSide).coin])}</strong>
          </a>)}
        </div>
        <div className="prediction-chart-metric">
          <div><span>{quote.trades.length ? '最近成交价' : '市场参考价'}</span>
            <div className="prediction-chart-price">{assetText(quote.trades[0]?.px ?? prices[symbol.coin])} <small>{market.quote} / 份</small></div>
          </div>
          {canTrade && <button type="button" className="prediction-ticket-jump"
            onClick={() => document.getElementById('prediction-order-heading')?.focus()}>下单 <ArrowDown size={14} /></button>}
        </div>
        <OutcomeChart candles={quote.candles} />
      </section>}
      {canTrade && <aside className="prediction-order-column">
        <PredictionTicket desk={desk} market={market} side={side} draft={draft} setDraft={setDraft}
          top={ready ? top : undefined} onConnect={onConnect} onDeposit={onDeposit} onTransfer={() => setTransfer(true)} />
        {desk.address && <PredictionConversions desk={desk} owner={desk.address} market={market} />}
      </aside>}
      {!market.fallback && <div className="prediction-depth">
        <BookPanel book={quote.book} ready={Boolean(ready)} onPrice={canTrade ? showQuote : undefined} unit={market.quote} />
        <section className="prediction-panel prediction-tape">
          <header><h2><ListOrdered size={17} />最近成交</h2></header>
          {quote.trades.length ? <table><thead><tr><th>时间</th><th>价格</th><th>份额</th></tr></thead><tbody>
            {quote.trades.slice(0, 10).map(trade => <tr key={trade.tid}><td>{predictionTime(trade.time)}</td>
              <td className={trade.side === 'B' ? 'prediction-positive' : 'prediction-negative'}>{assetText(trade.px)}</td><td>{assetText(trade.sz)}</td></tr>)}
          </tbody></table> : <p className="prediction-secondary">暂无成交记录</p>}
        </section>
      </div>}
      <section className="prediction-panel prediction-rules">
        <h2><BookOpen size={17} />结算规则</h2>
        {info.source && <p className="prediction-secondary">裁决依据 · {info.source}</p>}
        <p>{info.rule || '官方尚未提供详细规则。'}</p>
        {market.question && market.rule && market.rule !== info.rule && <p>{market.rule}</p>}
      </section>
    </div>
    {canTrade && transfer && desk.address && <AccountTransfer desk={desk} mode="mainnet" owner={desk.address} initialToPerp={false} onClose={() => setTransfer(false)} />}
  </>;
}

function PredictionTicket({ market, side, draft, setDraft, top, desk, onConnect, onDeposit, onTransfer }: {
  market: PredictionMarket; side: OutcomeSide; draft: PredictionDraft; setDraft: (draft: PredictionDraft) => void;
  top?: string; desk: TradeDesk; onConnect: () => void; onDeposit: () => void; onTransfer: () => void;
}) {
  const [feeDialog, setFeeDialog] = useState<string>();
  const owner = desk.address;
  const coin = draft.direction === 'buy' ? market.quote : predictionAsset(market.id, side).token;
  const available = desk.spot.failed ? undefined : predictionAvailable(desk.spot.data, coin, desk.accountMode);
  const amount = predictionOrderValues(draft);
  const overLimit = available !== undefined && amount && (draft.direction === 'buy' ? amount.notional : amount.size).gt(available);
  const pending = desk.pending.find(item => item.type === 'order');
  const limit = draft.tif === 'Gtc' ? '限价' : draft.direction === 'buy' ? '最高买价' : '最低卖价';
  const orderFee = desk.predictionOrderServiceFee(draft.direction);
  const fee = draft.direction === 'sell' ? desk.serviceFee : null;
  const estimatedFee = fee && amount ? serviceFeeAmount(amount.notional, fee) : undefined;
  const needsFeeConsent = orderFee === undefined && fee && desk.feeScope;
  const orderReady = Boolean(amount && available !== undefined && !overLimit && !pending && (draft.tif === 'Gtc' || top));
  async function submit() {
    if (!owner || !desk.authorized || desk.busy || orderFee === undefined || !orderReady) return;
    if (await desk.placePrediction(owner, draft.direction, () => preparePredictionOrder(owner, market, side, draft))) desk.refreshWalletBalances();
  }
  return <><form className="prediction-panel prediction-ticket" data-direction={draft.direction} onSubmit={event => { event.preventDefault(); void submit(); }}>
    <header><h2 id="prediction-order-heading" tabIndex={-1}><Layers3 size={17} />预测下单</h2><span>{market.sides[side]} · {market.quote}</span></header>
    <Segmented<PredictionDraft['direction']> className="prediction-ticket-direction" block aria-label="交易方向" value={draft.direction} options={[{ value: 'buy', label: '买入' }, { value: 'sell', label: '卖出' }]}
      onChange={direction => { setFeeDialog(undefined); setDraft({ ...draft, direction }); }} />
    <Segmented<PredictionDraft['tif']> className="prediction-ticket-types" block aria-label="委托类型" value={draft.tif} options={[{ value: 'Gtc', label: '限价单' }, { value: 'Ioc', label: '即时成交' }]}
      onChange={tif => setDraft({ ...draft, tif })} />
    <label>{limit}<Input aria-label={limit} inputMode="decimal" maxLength={18} suffix={market.quote} placeholder="0.00" value={draft.price}
      onChange={event => setDraft({ ...draft, price: event.target.value })} /></label>
    {top && <Button type="link" className="prediction-best" htmlType="button" onClick={() => setDraft({ ...draft, price: top })}>
      使用{draft.direction === 'buy' ? '卖一' : '买一'} {assetText(top)}
    </Button>}
    <label>数量<Input aria-label="份额数量" inputMode="decimal" maxLength={18} suffix="份" placeholder="0" value={draft.quantity}
      onChange={event => setDraft({ ...draft, quantity: event.target.value })} /></label>
    <dl className="prediction-estimate">
      <div><dt>可用</dt><dd>{assetText(available)} {draft.direction === 'buy' ? market.quote : '份'}</dd></div>
      <div><dt>{draft.direction === 'buy' ? '最高成交金额' : '全部成交的最低金额'}</dt><dd>{assetText(amount?.notional.toFixed())} {market.quote}</dd></div>
      <div><dt title="预计服务费按委托价格和份额估算，实际按卖出成交金额收取">Sprout 服务费</dt>
        <dd>{fee ? serviceFeePercent(fee) : '0%'}
          {estimatedFee && <> · 约 {estimatedFee.lt('0.000001') ? '< 0.000001' : assetText(estimatedFee.toFixed(6))} {market.quote}</>}
          {fee === undefined && ' · 配置暂不可用'}</dd></div>
    </dl>
    {draft.tif === 'Ioc' && <p className="prediction-secondary">按保护价格尝试立即成交，剩余份额自动撤销。</p>}
    {overLimit && <Alert type="warning" title="可用余额不足" />}
    {pending && <Alert type="info" title={pending.missing ? '上一笔订单暂无链上记录' : '正在核对上一笔订单'}
      action={pending.missing ? <Button onClick={() => desk.clearMissing(pending.id)}>已核对</Button> : undefined} />}
    {desk.notice && <Alert type={desk.notice.kind} title={desk.notice.text} />}
    {!owner ? <Button type="primary" icon={<Wallet size={15} />} disabled={desk.busy} onClick={onConnect}>连接钱包</Button>
      : !desk.authorized ? <Button type="primary" loading={desk.busy} onClick={desk.authorize}>授权主网交易</Button>
      : needsFeeConsent ? <Button type="primary" htmlType="button" loading={desk.busy} disabled={Boolean(pending)}
        onClick={() => setFeeDialog(needsFeeConsent)}>确认服务费</Button>
      : <Button type="primary" htmlType="submit" loading={desk.busy} disabled={!orderReady}>
        {draft.direction === 'buy' ? '买入' : '卖出'} · {market.sides[side]}</Button>}
    {owner && <div className="prediction-funding">
      {market.quote === 'USDC' && <Button onClick={onDeposit}>充值 USDC</Button>}
      {market.quote === 'USDC' && desk.accountMode === 'disabled' && <Button onClick={onTransfer}>划入现货</Button>}
    </div>}
    <p className="prediction-secondary">成交和结算手续费以 Hyperliquid 记录为准。</p>
  </form>
  {feeDialog && feeDialog === needsFeeConsent && fee && <ServiceFeeDialog fee={fee} prediction
    onClose={() => setFeeDialog(undefined)} onConfirm={() => { setFeeDialog(undefined); desk.approveServiceFee(feeDialog); }} />}
  </>;
}

function MarketDates({ info }: { info: MarketTitle }) {
  return <div className="prediction-dates">
    {info.starts !== undefined && <span>事件开始 <strong>{predictionTime(info.starts)}</strong></span>}
    {info.deadline !== undefined && <span>{info.deadlineLabel} <strong>{predictionTime(info.deadline)}</strong></span>}
    {(info.starts !== undefined || info.deadline !== undefined) && <span>北京时间</span>}
  </div>;
}

function SettlementDetail({ result, templates }: {
  result: NonNullable<SettledOutcomeResponse>; templates: Parameters<typeof toPredictionMarket>[1];
}) {
  const market = toPredictionMarket(result.spec, templates, undefined, result.question?.description);
  const title = result.question && predictionTitle(result.question, templates);
  const payout = predictionPayout(result);
  return <section className="prediction-panel prediction-settlement">
    <span className="prediction-network"><i />Hyperliquid 已结算</span>
    <h1>{title?.title ?? market.title}</h1>
    {title && <h2>{market.title}</h2>}
    <MarketDates info={title ?? market} />
    {payout && <dl className="prediction-estimate">{market.sides.map((label, index) => <div key={index}>
      <dt>「{label}」每份兑付</dt><dd>{payout[index]} {market.quote}</dd>
    </div>)}</dl>}
    {result.details && <p>{result.details}</p>}
    <p className="prediction-secondary">兑付由 HyperCore 自动结算。持仓页可查看关联记录。</p>
    <p>{title?.rule ?? market.rule}</p>
    {title && market.rule && title.rule !== market.rule && <p>{market.rule}</p>}
  </section>;
}

function BookPanel({ book, ready, onPrice, unit }: { book: Book | null; ready: boolean; onPrice?: (price: string) => void; unit: string }) {
  const rows = book && [book.levels[1].slice(0, 5).reverse(), book.levels[0].slice(0, 5)];
  const largest = rows ? Math.max(1, ...rows.flat().map(level => Number(level.sz) || 0)) : 1;
  return <section className="prediction-panel prediction-book">
    <header><h2><Layers3 size={17} />盘口</h2><span className="prediction-book-status" data-ready={ready}><i />{ready ? '实时' : '等待同步'}</span></header>
    {book && book.levels.some(side => side.length) ? <table><thead><tr><th>方向</th><th>价格 ({unit})</th><th>份额</th></tr></thead><tbody>
      {rows?.map((levels, side) => levels.map(level =>
        <tr key={side + '/' + level.px} data-bid={Boolean(side)}><td>{side ? '买' : '卖'}</td><td className={side ? 'prediction-positive' : 'prediction-negative'}>
          {onPrice ? <button type="button" className="prediction-level" onClick={() => onPrice(level.px)}
            aria-label={'使用价格 ' + level.px}>{assetText(level.px)}</button> : assetText(level.px)}
        </td><td className="prediction-book-size" style={{ '--depth-fill': (Number(level.sz) || 0) / largest * 100 + '%' } as CSSProperties}>
          {assetText(level.sz)}
        </td></tr>))}
    </tbody></table> : <p className="prediction-secondary">暂无挂单</p>}
  </section>;
}

function OutcomeChart({ candles }: { candles: CandleSnapshotResponse }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [cursor, setCursor] = useState<{ time: number; left: number; placeLeft: boolean }>();
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - 86_400_000;
  const points = useMemo(() => candles.map(candle => ({ time: candle.t, price: Number(candle.c) }))
    .filter(point => point.time >= start && point.time <= end && point.price >= 0 && point.price <= 1)
    .sort((a, b) => a.time - b.time), [candles, start, end]);
  const current = cursor && points.find(point => point.time === cursor.time);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    function draw() {
      if (!canvas || !context) return;
      const { width, height } = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.scale(ratio, ratio);
      const left = chartInset.left;
      const right = width - chartInset.right;
      const first = points[0];
      const last = points.at(-1);
      if (right <= left || !first || !last) return;
      const bottom = height - 24;
      const top = 10;
      const min = Math.min(...points.map(point => point.price));
      const max = Math.max(...points.map(point => point.price));
      const step = max - min > 0.48 ? 0.25 : max - min > 0.18 ? 0.1 : 0.05;
      const low = Math.max(0, Math.floor((min - step / 2) / step) * step);
      const high = Math.min(1, Math.ceil((max + step / 2) / step) * step);
      const x = (time: number) => left + (right - left) * (time - start) / (end - start);
      const y = (price: number) => bottom - (bottom - top) * (price - low) / (high - low);
      const palette = getComputedStyle(canvas);
      const accent = palette.getPropertyValue('--accent').trim();

      context.font = '11px ui-monospace, monospace';
      context.fillStyle = palette.getPropertyValue('--prediction-muted').trim();
      context.strokeStyle = palette.getPropertyValue('--prediction-line').trim();
      context.setLineDash([3, 4]);
      for (let tick = low; tick <= high + 0.001; tick += step) {
        const row = y(tick);
        context.beginPath();
        context.moveTo(left, row);
        context.lineTo(right, row);
        context.stroke();
        context.fillText(tick.toFixed(2), right + 9, row + 4);
      }
      for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
        const time = start + (end - start) * fraction;
        const column = x(time);
        context.beginPath();
        context.moveTo(column, top);
        context.lineTo(column, bottom);
        context.stroke();
        context.textAlign = fraction === 0 ? 'left' : fraction === 1 ? 'right' : 'center';
        context.fillText(chartTime.format(time), column, height - 5);
      }
      context.setLineDash([]);
      const line = new Path2D();
      line.moveTo(x(first.time), y(first.price));
      for (const point of points.slice(1)) line.lineTo(x(point.time), y(point.price));
      if (points.length > 1) {
        const area = new Path2D(line);
        area.lineTo(x(last.time), bottom);
        area.lineTo(x(first.time), bottom);
        area.closePath();
        const fill = context.createLinearGradient(0, top, 0, bottom);
        fill.addColorStop(0, accent);
        fill.addColorStop(1, 'transparent');
        context.fillStyle = fill;
        context.globalAlpha = 0.27;
        context.fill(area);
        context.globalAlpha = 1;
      }
      context.strokeStyle = palette.getPropertyValue('--accent-hover').trim();
      context.lineWidth = 2;
      context.lineJoin = 'round';
      context.stroke(line);
      context.beginPath();
      context.arc(x(last.time), y(last.price), 3.5, 0, Math.PI * 2);
      context.fillStyle = palette.getPropertyValue('--accent-strong').trim();
      context.fill();
    }
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [points, start, end]);
  return points.length ? <div className="prediction-chart-plot">
    <canvas ref={ref} className="prediction-canvas" role="img" aria-label="当前方向近 24 小时份额价格走势（北京时间）"
      onPointerLeave={() => setCursor(undefined)} onPointerMove={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        const width = rect.width - chartInset.left - chartInset.right;
        const position = (event.clientX - rect.left - chartInset.left) / width;
        if (width <= 0 || position < 0 || position > 1) { setCursor(undefined); return; }
        const time = start + (end - start) * position;
        const match = points.reduce((best, point) => Math.abs(time - point.time) < Math.abs(time - best.time) ? point : best, points[0]!);
        const left = chartInset.left + (match.time - start) / (end - start) * width;
        setCursor({ time: match.time, left, placeLeft: left > rect.width / 2 });
      }} />
    {current && <div className="prediction-chart-cursor" aria-hidden="true" style={{ left: cursor.left }} data-left={cursor.placeLeft}>
      <span>{chartTime.format(current.time)} <strong>{assetText(String(current.price))}</strong></span>
    </div>}
  </div> : <div className="prediction-chart-empty prediction-secondary"><Activity size={23} /><span>暂无价格走势</span></div>;
}
