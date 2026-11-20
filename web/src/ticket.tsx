import { lazy, Suspense, useState, type Dispatch, type SetStateAction } from 'react';
import { Alert, Button, Checkbox, ConfigProvider, Form, Input, Segmented, Select, Slider, Tooltip, type ThemeConfig } from 'antd';
import { ChevronDown, Settings2, Wallet } from 'lucide-react';
import Decimal from 'decimal.js';
import type { TradeDesk } from './desk';
import { accountModeLabels } from './account-center-data';
import { marketBase, marketQuote, numberText, priceText } from './market';
import { useMarketSlice, type MarketFeed } from './market-feed';
import { entryPrice, entrySize, estimateMarketExecution } from './order';
import { serviceFeePercent } from './service-fee';
import { BASE_TRADE_FEES, type Draft, type Market, type Mode, type QuantityUnit } from './types';
import { WorkspaceGrip } from './workspace';

type Props = { market?: Market; mode: Mode; desk: TradeDesk; onConnect: () => void; feed: MarketFeed; draft: Draft; setDraft: Dispatch<SetStateAction<Draft>> };

const orderTypes: { value: Draft['kind']; label: string }[] = [
  { value: 'market', label: '市价' },
  { value: 'limit', label: '限价' },
];
const orderSides: { value: Draft['side']; label: string }[] = [
  { value: 'buy', label: '买入 / 做多' },
  { value: 'sell', label: '卖出 / 做空' },
];
const sizeMarks = { 0: '0%', 25: '25%', 50: '50%', 75: '75%', 100: '100%' };
const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value)));
const LeverageDialog = lazy(() => import('./leverage-dialog'));
const ServiceFeeModal = lazy(() => import('antd/es/modal'));
const buyTheme: ThemeConfig = {};
const sellTheme: ThemeConfig = {
  token: {
    colorPrimary: '#fa7989', colorPrimaryHover: '#ffacbb', colorPrimaryActive: '#e9667b',
    colorPrimaryBorder: '#765063', colorPrimaryBorderHover: '#ef8298',
    controlOutline: '#fa798942', controlItemBgHover: '#30232d',
  },
  components: {
    Segmented: { itemHoverBg: '#30232d', itemHoverColor: '#ffacbb', itemActiveBg: '#3d2935' },
    Input: { activeShadow: '0 0 0 2px #fa798926' },
    InputNumber: { hoverBorderColor: '#ef8298', activeBorderColor: '#fa7989', activeShadow: '0 0 0 2px #fa798926' },
    Select: { optionActiveBg: '#30232d', optionSelectedBg: '#3d2935', optionSelectedColor: '#ffb9c5' },
    Slider: {
      railBg: '#422e3b', railHoverBg: '#5d3e4e', trackBg: '#fa7989', trackHoverBg: '#ffacbb', trackBgDisabled: '#573e4a',
      handleColor: '#fa7989', handleActiveColor: '#ffacbb', handleActiveOutlineColor: '#fa79892e',
      handleColorDisabled: '#886575', dotBorderColor: '#765063', dotActiveBorderColor: '#fa7989',
    },
    Tooltip: { colorBgSpotlight: '#3d2935' },
  },
};

export function Ticket({ market, mode, desk, onConnect, feed, draft, setDraft }: Props) {
  const [settings, setSettings] = useState<'open' | 'closing'>();
  const [feeDialog, setFeeDialog] = useState<string>();
  const [previewRatio, setPreviewRatio] = useState(0);
  const [ratioInput, setRatioInput] = useState<string>();
  const book = useMarketSlice(feed, market?.symbol, value => draft.kind === 'market' ? value.executionBook : undefined);
  const stale = useMarketSlice(feed, market?.symbol, value => value.stale);
  const reference = useMarketSlice(feed, market?.symbol, value => value.context?.markPx ?? value.book?.levels[0][0]?.px);
  const demo = mode === 'demo';
  const quote = marketQuote(market);
  const connected = demo ? desk.demoActive : Boolean(desk.address);
  const ready = demo ? connected : desk.authorized;
  const side = draft.side === 'buy' ? '做多' : '做空';
  const unresolved = desk.pending.some(p => p.type === 'order');
  const leverage = desk.leverage?.value ?? (demo ? 1 : undefined);
  const leverageMode = market?.onlyIsolated || desk.leverage?.type === 'isolated' ? '逐仓' : '全仓';
  const change = (values: Partial<Draft>) => setDraft(old => ({ ...old, ...values }));
  const base = market ? marketBase(market) : '—';
  const unit = draft.sizeUnit ?? 'base';
  const available = connected && !demo
    ? desk.leverage?.availableToTrade?.[draft.side === 'buy' ? 0 : 1]
      ?? (desk.accountFresh && desk.accountMode !== 'unifiedAccount' && desk.accountMode !== 'portfolioMargin' ? desk.account.available : undefined)
    : demo ? desk.account.available : '0';
  const position = desk.account.positions.find(p => p.coin === market?.symbol);
  const positionSize = new Decimal(position?.szi ?? 0);
  const fees = demo ? { taker: '0', maker: '0' } : desk.fees ?? BASE_TRADE_FEES;
  const orderFee = desk.orderServiceFee(draft.reduceOnly);
  const needsFeeConsent = ready && orderFee === undefined && Boolean(desk.serviceFee);
  const feeUnavailable = ready && orderFee === undefined && desk.serviceFee === undefined;
  let limit: Decimal | undefined;
  let value: Decimal | undefined;
  let slippage: number | undefined;
  if (market) {
    try {
      limit = entryPrice(draft, market, book, stale);
      const size = entrySize(draft, market, limit);
      if (draft.kind === 'market') {
        const estimate = estimateMarketExecution(book, draft.side, size, limit);
        value = estimate?.value;
        slippage = estimate?.slippage;
      } else value = limit.mul(size);
    } catch { /* Inputs can be incomplete while editing. */ }
  }
  const sizingPrice = limit ?? (reference && Number(reference) > 0 ? new Decimal(reference) : undefined);
  const closing = !positionSize.isZero() && (draft.side === 'buy' ? positionSize.isNegative() : positionSize.isPositive());
  const maximum = draft.reduceOnly ? (closing ? positionSize.abs() : new Decimal(0))
    : available !== undefined && sizingPrice && leverage ? Decimal.max(0, new Decimal(available).mul(leverage).div(sizingPrice)) : new Decimal(0);
  const canSize = Boolean(connected && market && maximum.gt(0) && (unit === 'base' || sizingPrice));
  let ratio = canSize ? 0 : previewRatio;
  let quantity: Decimal | undefined;
  try {
    if (draft.size) quantity = new Decimal(draft.size);
    if (quantity?.isFinite() && canSize) {
      const inBase = unit === 'quote' && sizingPrice ? quantity.div(sizingPrice) : quantity;
      ratio = clampPercent(inBase.div(maximum).mul(100).toNumber());
    }
  } catch { /* Keep the slider at zero until the amount is valid. */ }

  function amountFor(baseSize: Decimal, target: QuantityUnit) {
    if (!market || !baseSize.isFinite() || baseSize.lte(0)) return '';
    const amount = target === 'quote' && sizingPrice ? baseSize.mul(sizingPrice).toDecimalPlaces(6, Decimal.ROUND_DOWN)
      : baseSize.toDecimalPlaces(market.szDecimals, Decimal.ROUND_DOWN);
    return amount.gt(0) ? amount.toFixed() : '';
  }

  function selectUnit(target: QuantityUnit) {
    if (!quantity || !sizingPrice) { change({ sizeUnit: target, size: '' }); return; }
    change({ sizeUnit: target, size: amountFor(unit === 'quote' ? quantity.div(sizingPrice) : quantity, target) });
  }

  function applyRatio(percent: number) {
    const next = clampPercent(percent);
    if (canSize) change({ size: amountFor(maximum.mul(next).div(100), unit) });
    else setPreviewRatio(next);
  }

  function editRatio(input: string) {
    const text = input.normalize('NFKC').trim().replace(/%$/, '').trim();
    if (text !== '' && !/^-?\d+$/.test(text)) return;
    const next = clampPercent(Number(text));
    setRatioInput(text === '' ? '' : String(next));
    applyRatio(next);
  }

  const margin = value && (draft.reduceOnly ? new Decimal(0) : leverage ? value.div(leverage) : undefined);
  const quoteAmount = (amount?: Decimal) => amount ? numberText(amount.toFixed()) + ' ' + quote : 'N/A';
  const percentText = (n?: number, digits = 2) => n === undefined || !Number.isFinite(n) ? 'N/A' : numberText(n, digits) + '%';
  const feeText = percentText(Number(fees.taker) * 100, 4) + ' / ' + percentText(Number(fees.maker) * 100, 4);
  const previewFee = orderFee === undefined ? desk.serviceFee : orderFee;
  const estimatedFee = previewFee && value?.mul(previewFee.rateTenthsBps).div(100_000);
  const serviceFeeText = previewFee ? serviceFeePercent(previewFee) : previewFee === null ? '0%' : '—';

  function submit() {
    if (!connected) { onConnect(); return; }
    if (!ready) { desk.authorize(); return; }
    if (orderFee === undefined) {
      if (desk.feeScope) setFeeDialog(desk.feeScope);
      return;
    }
    if (market) {
      const latest = feed.readOrderBook(market.symbol);
      desk.place(draft, market, latest.book, latest.stale);
    }
  }

  return <section className="panel order-panel" id="order-form">
    <div className="panel-head workspace-drag-handle">
      <div className="ticket-heading"><WorkspaceGrip label="下单区" /><h2><Settings2 size={15} /> 下单</h2></div>
      <div className="ticket-settings">
        <Button className="leverage-trigger" disabled={!market || desk.busy} onClick={() => setSettings('open')}
          aria-label="调整保证金模式和杠杆">{leverageMode} {leverage ? leverage + '×' : '杠杆'} <ChevronDown size={13}/></Button>
        {desk.accountMode && <span className="ticket-account-mode">{accountModeLabels[desk.accountMode]}</span>}
      </div>
    </div>
    <ConfigProvider theme={draft.side === 'sell' ? sellTheme : buyTheme}>
    <Form className="ticket" data-side={draft.side} onFinish={submit}>
      <Segmented block className="trade-switch order-types" aria-label="订单类型" options={orderTypes} value={draft.kind} onChange={kind => change({ kind })} />
      <Segmented block size="middle" className="trade-switch side-toggle" aria-label="交易方向"
        options={orderSides} value={draft.side} onChange={side => change({ side })} />
      <dl className="ticket-balances">
        <div><dt>可用保证金</dt><dd>{numberText(available)} <small>{quote}</small></dd></div>
        <div><dt>当前仓位</dt><dd>{market && (!connected || desk.accountFresh) ? numberText(positionSize.toFixed(), market.szDecimals) : '—'} <small>{base}</small></dd></div>
      </dl>
      {draft.kind === 'limit' && <Input className="field" aria-label="价格" prefix="价格" suffix={quote} inputMode="decimal"
        autoComplete="off" maxLength={26} value={draft.price} placeholder={reference ? priceText(reference) : '0.00'} onChange={e => change({ price: e.target.value })}/>}
      <div className="quantity-field">
        <label htmlFor="order-quantity">数量</label>
        <Input id="order-quantity" className="quantity-input" variant="borderless" aria-label="数量"
          inputMode="decimal" autoComplete="off" maxLength={26} value={draft.size} placeholder="0.00" onChange={e => change({ size: e.target.value })}/>
        <Select className="quantity-unit" variant="borderless" virtual={false} aria-label="数量单位" value={unit} onChange={selectUnit}
          classNames={draft.side === 'sell' ? { popup: { root: 'ticket-sell-popup' } } : undefined}
          disabled={!market} options={[{ value: 'base', label: base }, { value: 'quote', label: quote }]} />
      </div>
      <div className="ticket-sizing">
        <Slider ariaLabelForHandle="下单比例" marks={sizeMarks} value={ratioInput === undefined ? ratio : Number(ratioInput)}
          min={0} max={100} disabled={!market} onChange={percent => { setRatioInput(undefined); applyRatio(percent); }}
          tooltip={{ formatter: percent => percent + '%' }} />
        <Input className="ticket-percent" aria-label="下单比例百分数" aria-description="输入 0 到 100 的整数"
          suffix="%" inputMode="numeric" autoComplete="off" value={ratioInput ?? String(ratio)} disabled={!market}
          onFocus={event => event.currentTarget.select()} onChange={event => editRatio(event.target.value)}
          onBlur={() => setRatioInput(undefined)}
          onPressEnter={event => { event.preventDefault(); event.currentTarget.blur(); }} />
      </div>
      <div className="ticket-options">
        <Checkbox checked={draft.reduceOnly} onChange={e => change({ reduceOnly: e.target.checked, protect: false })}>只减仓</Checkbox>
        <Tooltip title={demo ? '附带止盈止损可在联网交易模式下使用' : '附带止盈止损通常在主单完全成交后生效，以标记价格触发。'}>
          <span><Checkbox checked={Boolean(draft.protect && !draft.reduceOnly)} disabled={draft.reduceOnly || demo}
            onChange={e => change({ protect: e.target.checked })}>止盈 / 止损</Checkbox></span>
        </Tooltip>
      </div>
      {draft.protect && !draft.reduceOnly && !demo && <div className="ticket-protection">
        <Input className="field" aria-label="止盈价" prefix="止盈价" suffix={quote} inputMode="decimal"
          autoComplete="off" maxLength={26} value={draft.takeProfit ?? ''} placeholder="标记价格触发" onChange={e => change({ takeProfit: e.target.value })} />
        <Input className="field" aria-label="止损价" prefix="止损价" suffix={quote} inputMode="decimal"
          autoComplete="off" maxLength={26} value={draft.stopLoss ?? ''} placeholder="标记价格触发" onChange={e => change({ stopLoss: e.target.value })} />
      </div>}
      <Button htmlType="submit" type="primary" block className={'action-primary submit' + (ready && draft.side === 'buy' ? ' submit-buy' : '')}
        icon={!ready && <Wallet size={15} />} loading={desk.busy} disabled={!market || desk.busy || feeUnavailable ||
          (ready && (unresolved || (!needsFeeConsent && draft.kind === 'market' && stale)))}>
        {desk.busy ? '处理中…' : !connected ? demo ? '启动模拟交易' : '连接钱包' : !ready ? '授权交易' : unresolved ? '等待订单确认'
          : feeUnavailable ? '费率暂不可用' : needsFeeConsent ? '确认服务费' : draft.reduceOnly ? '提交只减仓单' : '提交' + side + '单'}
      </Button>
      {desk.notice && <Alert key={desk.notice.kind + ':' + desk.notice.text} className="notice" role="status" type={desk.notice.kind} title={desk.notice.text} showIcon />}
      {desk.pending.map(item => <Alert className="notice" type="info" showIcon key={item.id}
        title={`${item.symbol} · ${item.type === 'order' ? '下单' : '撤单'} · ${item.missing ? '链上未查到结果' : '待确认'}`}
        action={item.missing ? <Button onClick={() => desk.clearMissing(item.id)}>关闭提示</Button> : undefined} />)}
      <dl className="ticket-summary" aria-label="订单预览">
        <div><dt title="当前仓位的强平价">强平价格</dt><dd>{desk.accountFresh && position?.liquidationPx ? priceText(position.liquidationPx) + ' ' + quote : 'N/A'}</dd></div>
        <div><dt>订单价值</dt><dd>{quoteAmount(value)}</dd></div>
        <div><dt title="按订单价值除以当前杠杆估算">所需保证金</dt><dd>{quoteAmount(margin)}</dd></div>
        {draft.kind === 'market' && <div><dt title="按可成交盘口估算，实际成交价格可能变化">滑点</dt>
          <dd className="ticket-slippage">预估 {draft.size ? percentText(slippage) : '0%'} / 上限 {percentText(Number(draft.slippage))}</dd></div>}
        <div><dt title={market?.dex ? '此市场的实际费率按市场规则与报价币计算，当前为参考费率' : '费率按吃单 / 挂单顺序显示'}>{demo ? '模拟费率' : '费用'}</dt><dd>{feeText}</dd></div>
        {previewFee !== null && !demo && <div><dt title="按实际成交金额收取，未成交部分免收">春芽服务费</dt><dd>{serviceFeeText}
          {estimatedFee && <> · 约 {estimatedFee.lt('0.000001') ? '< 0.000001' : numberText(estimatedFee.toFixed(), 6)} {quote}</>}
        </dd></div>}
      </dl>
    </Form>
    </ConfigProvider>
    {feeDialog && feeDialog === desk.feeScope && desk.serviceFee && <Suspense fallback={null}><ServiceFeeModal title="确认春芽服务费" className="service-fee-dialog" open
      okText="确认并核验授权" cancelText="取消" onCancel={() => setFeeDialog(undefined)}
      onOk={() => { setFeeDialog(undefined); desk.approveServiceFee(feeDialog); }}>
      <p>按实际成交金额收取 <strong>{serviceFeePercent(desk.serviceFee)}</strong>，基础交易费另计。未成交的部分免收春芽服务费。</p>
      <p>本次申请的费率上限为 <strong>{serviceFeePercent(desk.serviceFee)}</strong>。已有足够授权时可直接确认。</p>
      <p>收款地址 <code className="service-fee-recipient">{desk.serviceFee.recipient}</code></p>
      <p>未授权时，仍可撤单或免春芽服务费提交只减仓单。</p>
    </ServiceFeeModal></Suspense>}
    {settings && market && <Suspense fallback={null}>
      <LeverageDialog key={market.symbol} marketLabel={base + ' / ' + quote} onlyIsolated={market.onlyIsolated}
        open={settings === 'open'} max={market.maxLeverage}
        leverage={leverage ?? Math.min(20, market.maxLeverage)} cross={desk.leverage?.type !== 'isolated'}
        needsWallet={!demo && !connected} needsAuthorization={!demo && connected && !ready}
        busy={desk.busy} error={desk.notice?.kind === 'error' ? desk.notice.text : undefined}
        onClose={() => setSettings('closing')} afterClose={() => setSettings(undefined)} onSave={async (value, cross) => {
          if (!demo && !connected) { setSettings('closing'); onConnect(); return; }
          if (await desk.changeLeverage(market, value, cross)) setSettings('closing');
        }} />
    </Suspense>}
  </section>;
}
