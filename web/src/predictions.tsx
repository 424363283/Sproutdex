import { useEffect, useMemo, useRef, useState, type MouseEventHandler } from 'react';
import { Alert, Button, Input, Segmented } from 'antd';
import { ArrowLeft, ArrowRight, BookOpen, Search, Wallet } from 'lucide-react';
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
import type { Book } from './types';
import './predictions.css';

type Props = {
  desk: TradeDesk;
  search: string;
  followPageLink: MouseEventHandler<HTMLElement>;
  onConnect: () => void;
  onDeposit?: () => void;
  tradingEnabled: boolean;
};

export default function Predictions(props: Props) {
  const { desk, search, followPageLink, onConnect, tradingEnabled } = props;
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

  return <main className="prediction-page">
    {!tradingEnabled && <Alert className="prediction-preview-note" type="info" showIcon title="当前可浏览主网行情，钱包交易在站点主网模式开放。" />}
    {id === undefined ? <MarketList groups={catalog.groups} prices={feed.mids} loading={!feed.meta} failed={feed.failed}
      onRefresh={feed.refresh} followPageLink={followPageLink} /> : <>
      <a className="prediction-back" href="/predictions" onClick={followPageLink}><ArrowLeft size={16} />全部市场</a>
      {market ? <MarketDetail key={market.id + '/' + side} market={market} group={group} side={side}
        quote={quote} feedFailed={feed.failed} prices={feed.mids} {...props} />
        : settlement?.data ? <SettlementDetail result={settlement.data} templates={feed.templates} />
        : <section className="prediction-panel prediction-empty" role="status">
          {settlement?.failed ? '结算信息暂时无法读取，正在重试。' : settlement?.data === null && feed.meta
            ? '该市场暂无可用记录。' : '正在读取市场状态…'}
        </section>}
    </>}
    {tradingEnabled && <PredictionActivity desk={desk} markets={catalog.byId} onConnect={onConnect} followPageLink={followPageLink} />}
  </main>;
}

function MarketList({ groups, prices, loading, failed, onRefresh, followPageLink }: {
  groups: PredictionGroup[]; prices: Record<string, string>; loading: boolean; failed: boolean;
  onRefresh: () => void; followPageLink: Props['followPageLink'];
}) {
  const [filter, setFilter] = useState('');
  const [category, setCategory] = useState('全部');
  const [limit, setLimit] = useState(24);
  const categories = ['全部', ...new Set(groups.map(group => group.category))];
  const term = filter.trim().toLowerCase();
  const markets = groups.filter(group => (category === '全部' || group.category === category) &&
    (!term || [group.title, group.market.publisher, ...group.options.map(option => option.title)].some(text => text.toLowerCase().includes(term))));
  return <>
    <header className="prediction-list-header">
      <div><span className="prediction-network"><i />Hyperliquid 主网</span><h1>预测市场</h1></div>
      <Input aria-label="搜索市场" prefix={<Search size={16} />} value={filter} allowClear placeholder="搜索题目或发布方"
        onChange={event => { setFilter(event.target.value); setLimit(24); }} />
    </header>
    <div className="prediction-categories" aria-label="市场分类">
      {categories.map(value => <Button key={value} type={category === value ? 'primary' : 'default'} aria-pressed={category === value}
        onClick={() => { setCategory(value); setLimit(24); }}>{value}</Button>)}
    </div>
    {failed && <Alert type="warning" title="市场目录暂时无法刷新" action={<Button onClick={onRefresh}>重试</Button>} />}
    {markets.length === 0 && <section className="prediction-panel prediction-empty" role="status">
      {loading ? '正在读取主网市场…' : term ? '没有匹配的市场。' : '当前分类暂无可交易市场。'}
    </section>}
    <div className="prediction-cards">
      {markets.slice(0, limit).map(group => {
        const { market } = group;
        const options = group.options.filter(option => !option.fallback);
        return <a className="prediction-panel prediction-card" key={market.id} href={predictionLink(market.id)} onClick={followPageLink}>
          <div className="prediction-card-meta"><span>{group.category}</span><span>{market.publisher}</span></div>
          <h2>{group.title}</h2>
          <div className="prediction-card-quotes">
            {market.question ? options.slice(0, 3).map(option => <span key={option.id}>
              <span>{option.title}</span><strong>{assetText(prices[predictionAsset(option.id, 0).coin])}</strong>
            </span>) : market.sides.map((label, index) => <span key={index}>
              {label}<strong>{assetText(prices[predictionAsset(market.id, index as OutcomeSide).coin])}</strong>
            </span>)}
          </div>
          <div className="prediction-card-footer"><span>{group.deadline === undefined ? '查看结算规则' : group.deadlineLabel + ' ' + predictionTime(group.deadline)}</span><ArrowRight size={15} /></div>
        </a>;
      })}
    </div>
    {limit < markets.length && <div className="prediction-more"><Button onClick={() => setLimit(value => value + 24)}>加载更多</Button></div>}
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
    <header className="prediction-detail-header">
      <span className="prediction-network"><i />Hyperliquid 主网 · {market.publisher}</span>
      <h1>{info.title}</h1>
      <MarketDates info={info} />
    </header>
    {market.question && <div className="prediction-options prediction-question-options" aria-label="题目选项">
      {group?.options.map(option => <a key={option.id} aria-current={option.id === market.id ? 'true' : undefined}
        href={predictionLink(option.id)} onClick={followPageLink}>{option.title}</a>)}
      {market.question.settledNamedOutcomes.map(id => <a key={id} href={predictionLink(id)} onClick={followPageLink}>已结算结果 #{id}</a>)}
    </div>}
    {!market.fallback && <div className="prediction-options" aria-label="结果方向">{market.sides.map((label, index) => <a key={index}
      href={predictionLink(market.id, index as OutcomeSide)} onClick={followPageLink} aria-current={side === index ? 'true' : undefined}>{label}</a>)}</div>}
    <div className="prediction-detail-grid" data-trading={canTrade}>
      <div className="prediction-market-column">
        {!market.fallback && <>
          <section className="prediction-panel prediction-chart">
            <header><h2>份额价格 · {market.sides[side]}</h2></header>
            <div className="prediction-chart-price">{assetText(quote.trades[0]?.px ?? prices[symbol.coin])} <small>{market.quote} / 份</small></div>
            <OutcomeChart candles={quote.candles} />
          </section>
          <div className="prediction-depth">
            <BookPanel book={quote.book} ready={Boolean(ready)} onPrice={canTrade ? showQuote : undefined} unit={market.quote} />
            <section className="prediction-panel prediction-tape">
              <h2>最近成交</h2>
              {quote.trades.length ? <table><thead><tr><th>时间</th><th>价格</th><th>份额</th></tr></thead><tbody>
                {quote.trades.slice(0, 10).map(trade => <tr key={trade.tid}><td>{predictionTime(trade.time)}</td>
                  <td className={trade.side === 'B' ? 'prediction-positive' : 'prediction-negative'}>{assetText(trade.px)}</td><td>{assetText(trade.sz)}</td></tr>)}
              </tbody></table> : <p className="prediction-secondary">暂无成交记录</p>}
            </section>
          </div>
        </>}
        <section className="prediction-panel prediction-rules">
          <h2><BookOpen size={16} />结算规则</h2>
          {info.source && <p className="prediction-secondary">裁决依据 · {info.source}</p>}
          <p>{info.rule || '官方尚未提供详细规则。'}</p>
          {market.question && market.rule && market.rule !== info.rule && <p>{market.rule}</p>}
        </section>
      </div>
      {canTrade && <aside className="prediction-market-column">
        <PredictionTicket desk={desk} market={market} side={side} draft={draft} setDraft={setDraft}
          top={ready ? top : undefined} onConnect={onConnect} onDeposit={onDeposit} onTransfer={() => setTransfer(true)} />
        {desk.address && <PredictionConversions desk={desk} owner={desk.address} market={market} />}
      </aside>}
    </div>
    {canTrade && transfer && desk.address && <AccountTransfer desk={desk} mode="mainnet" owner={desk.address} initialToPerp={false} onClose={() => setTransfer(false)} />}
  </>;
}

function PredictionTicket({ market, side, draft, setDraft, top, desk, onConnect, onDeposit, onTransfer }: {
  market: PredictionMarket; side: OutcomeSide; draft: PredictionDraft; setDraft: (draft: PredictionDraft) => void;
  top?: string; desk: TradeDesk; onConnect: () => void; onDeposit?: () => void; onTransfer: () => void;
}) {
  const owner = desk.address;
  const coin = draft.direction === 'buy' ? market.quote : predictionAsset(market.id, side).token;
  const available = desk.spot.failed ? undefined : predictionAvailable(desk.spot.data, coin, desk.accountMode);
  const amount = predictionOrderValues(draft);
  const overLimit = available !== undefined && amount && (draft.direction === 'buy' ? amount.notional : amount.size).gt(available);
  const pending = desk.pending.find(item => item.type === 'order');
  const limit = draft.tif === 'Gtc' ? '限价' : draft.direction === 'buy' ? '最高买价' : '最低卖价';
  async function submit() {
    if (!owner || !amount || overLimit || (draft.tif === 'Ioc' && !top)) return;
    if (await desk.placePrediction(owner, () => preparePredictionOrder(owner, market, side, draft))) desk.refreshWalletBalances();
  }
  return <form className="prediction-panel prediction-ticket" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <header><h2>下单</h2><span>{market.sides[side]} · {market.quote}</span></header>
    <Segmented<PredictionDraft['direction']> block aria-label="交易方向" value={draft.direction} options={[{ value: 'buy', label: '买入' }, { value: 'sell', label: '卖出' }]}
      onChange={direction => setDraft({ ...draft, direction })} />
    <Segmented<PredictionDraft['tif']> block aria-label="委托类型" value={draft.tif} options={[{ value: 'Gtc', label: '限价单' }, { value: 'Ioc', label: '即时成交' }]}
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
    </dl>
    {draft.tif === 'Ioc' && <p className="prediction-secondary">按保护价格尝试立即成交，剩余份额自动撤销。</p>}
    {overLimit && <Alert type="warning" title="可用余额不足" />}
    {pending && <Alert type="info" title={pending.missing ? '上一笔订单暂无链上记录' : '正在核对上一笔订单'}
      action={pending.missing ? <Button onClick={() => desk.clearMissing(pending.id)}>已核对</Button> : undefined} />}
    {desk.notice && <Alert type={desk.notice.kind} title={desk.notice.text} />}
    {!owner ? <Button type="primary" icon={<Wallet size={15} />} disabled={desk.busy} onClick={onConnect}>连接钱包</Button>
      : !desk.authorized ? <Button type="primary" loading={desk.busy} onClick={desk.authorize}>授权主网交易</Button>
      : <Button type="primary" htmlType="submit" loading={desk.busy} disabled={!amount || available === undefined || Boolean(overLimit || pending) ||
        (draft.tif === 'Ioc' && !top)}>{draft.direction === 'buy' ? '买入' : '卖出'} · {market.sides[side]}</Button>}
    {owner && <div className="prediction-funding">
      {onDeposit && market.quote === 'USDC' ? <Button onClick={onDeposit}>充值 USDC</Button> :
        <Button href="https://app.hyperliquid.xyz/trade" target="_blank" rel="noopener noreferrer">前往 Hyperliquid 充值</Button>}
      {market.quote === 'USDC' && desk.accountMode === 'disabled' && <Button onClick={onTransfer}>划入现货</Button>}
    </div>}
    <p className="prediction-secondary">成交和结算手续费以 Hyperliquid 记录为准。</p>
  </form>;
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
  return <section className="prediction-panel prediction-book">
    <header><h2>盘口</h2><span className={ready ? 'prediction-positive' : 'prediction-secondary'}>{ready ? '实时' : '等待同步'}</span></header>
    {book && book.levels.some(side => side.length) ? <table><thead><tr><th>方向</th><th>价格 ({unit})</th><th>份额</th></tr></thead><tbody>
      {[book.levels[1].slice(0, 5).reverse(), book.levels[0].slice(0, 5)].map((levels, side) => levels.map(level =>
        <tr key={side + '/' + level.px}><td>{side ? '买' : '卖'}</td><td className={side ? 'prediction-positive' : 'prediction-negative'}>
          {onPrice ? <button type="button" className="prediction-level" onClick={() => onPrice(level.px)}
            aria-label={'使用价格 ' + level.px}>{assetText(level.px)}</button> : assetText(level.px)}
        </td><td>{assetText(level.sz)}</td></tr>))}
    </tbody></table> : <p className="prediction-secondary">暂无挂单</p>}
  </section>;
}

function OutcomeChart({ candles }: { candles: CandleSnapshotResponse }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    const points = candles.map(candle => ({ t: candle.t, p: Number(candle.c) }))
      .filter(point => Number.isFinite(point.p) && Number.isFinite(point.t)).sort((a, b) => a.t - b.t);
    function draw() {
      if (!canvas || !context) return;
      const { width, height } = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      context.scale(ratio, ratio);
      const left = 8;
      const right = width - 43;
      const bottom = height - 24;
      const top = 12;
      for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
        const y = bottom - (bottom - top) * tick;
        context.strokeStyle = '#293946';
        context.fillStyle = '#95a5b5';
        context.font = '11px monospace';
        context.beginPath(); context.moveTo(left, y); context.lineTo(right, y); context.stroke();
        context.fillText(tick.toFixed(2), right + 7, y + 4);
      }
      const first = points[0]?.t;
      if (first === undefined) return;
      const period = Math.max(1, points[points.length - 1]!.t - first);
      context.strokeStyle = '#35d5a1';
      context.lineWidth = 2;
      context.beginPath();
      points.forEach((point, index) => {
        const x = left + (right - left) * (point.t - first) / period;
        const y = bottom - (bottom - top) * point.p;
        if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
      });
      context.stroke();
      if (points.length === 1) {
        context.fillStyle = '#35d5a1';
        context.beginPath(); context.arc(left, bottom - (bottom - top) * points[0]!.p, 3, 0, Math.PI * 2); context.fill();
      }
      context.fillStyle = '#95a5b5';
      context.fillText('过去 24 小时', left, height - 5);
    }
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [candles]);
  return candles.length ? <canvas ref={ref} className="prediction-canvas" role="img" aria-label="当前方向过去 24 小时份额价格走势" />
    : <div className="prediction-empty prediction-secondary">暂无价格走势</div>;
}
