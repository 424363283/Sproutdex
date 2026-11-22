import { lazy, Suspense, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Segmented } from 'antd';
import { ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, Wallet } from 'lucide-react';
import type { SpotClearinghouseStateResponse, SpotMetaAndAssetCtxsResponse } from '@nktkas/hyperliquid/api/info';
import Decimal from 'decimal.js';
import type { PerpetualOverview } from './account';
import { useAccountInfo } from './account-center-data';
import type { TradeDesk } from './desk';
import type { FundingView } from './funding';
import { marketQuote, numberText } from './market';
import { EquityTicker } from './trading-motion';
import type { Address, LiveMode, Market, Mode } from './types';

const readSpotPrices = async (mode: LiveMode, _owner: Address, signal: AbortSignal) =>
  (await import('./hyperliquid')).fetchSpotPrices(mode, signal);
const TransferModal = lazy(() => import('antd/es/modal'));

function decimal(value?: string) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return undefined;
  return new Decimal(value);
}

function spotEquity(state: SpotClearinghouseStateResponse | undefined, data: SpotMetaAndAssetCtxsResponse | undefined) {
  if (!state || !Array.isArray(state.balances)) return undefined;
  const prices = new Map<number, Decimal>([[0, new Decimal(1)]]);
  if (data) {
    const [metadata, contexts] = data;
    const byCoin = new Map(contexts.map(context => [context.coin, context]));
    for (const pair of metadata.universe) {
      const [base, quote] = pair.tokens;
      if (quote !== 0 || base === undefined) continue;
      const context = byCoin.get(pair.name);
      const price = decimal(context?.midPx ?? context?.markPx);
      if (price?.gt(0)) prices.set(base, price);
    }
  }
  let total = new Decimal(0);
  for (const balance of state.balances) {
    const amount = decimal(balance.total);
    if (!amount) return undefined;
    if (amount.isZero()) continue;
    const price = balance.coin === 'USDC' ? prices.get(0) : 'token' in balance ? prices.get(balance.token) : undefined;
    if (!price) return undefined;
    total = total.plus(amount.mul(price));
  }
  return total;
}

function sumMetric(rows: PerpetualOverview[], field: 'crossNotional' | 'maintenance') {
  if (!rows.length) return undefined;
  let total = new Decimal(0);
  for (const row of rows) {
    const amount = decimal(row[field]);
    if (!amount) return undefined;
    total = total.plus(amount);
  }
  return total;
}

function ratio(exposure: Decimal | undefined, equity: Decimal | undefined) {
  if (!exposure || !equity) return undefined;
  return exposure.isZero() ? new Decimal(0) : equity.gt(0) ? exposure.div(equity) : undefined;
}

function amountText(value: Decimal | undefined, quote = 'USDC') {
  if (!value) return '—';
  const text = numberText(value.toFixed());
  return quote === 'USDC' ? '$' + text : text + ' ' + quote;
}

type Props = {
  desk: TradeDesk;
  mode: Mode;
  quote: string;
  dex?: string;
  markets: Market[];
  onConnect: () => void;
  onFunding: (view: FundingView) => void;
};

export function AccountEquity({ desk, mode, quote, dex = '', markets, onConnect, onFunding }: Props) {
  const [transfer, setTransfer] = useState(false);
  const demo = mode === 'demo';
  const owner = desk.address;
  const empty = demo || !owner;
  const zero = new Decimal(0);
  const spotBalances = Array.isArray(desk.spot.data?.balances) ? desk.spot.data.balances : undefined;
  const needsPrices = spotBalances?.some(balance => balance.coin !== 'USDC' && Number(balance.total) !== 0);
  const prices = useAccountInfo(mode, needsPrices ? owner : undefined, readSpotPrices, 60_000, 0);
  const spotTotal = useMemo(() => spotEquity(desk.spot.data, prices.data), [desk.spot.data, prices.data]);
  const spot = empty ? zero : spotTotal;
  const selected = desk.accountFresh ? desk.perpetualOverviews.get(dex) : undefined;
  const account = desk.accountFresh ? desk.perpetualBalances.get(dex) : undefined;
  const unified = desk.accountMode === 'unifiedAccount';
  const shared = unified || desk.accountMode === 'portfolioMargin';
  const sameCollateral = useMemo(() => {
    const venues = new Set(markets.filter(market => marketQuote(market) === quote).map(market => market.dex ?? ''));
    venues.add(dex);
    return venues;
  }, [markets, quote, dex]);
  const risk = shared && desk.accountFresh
    ? [...desk.perpetualOverviews].filter(([venue]) => sameCollateral.has(venue)).map(([, overview]) => overview)
    : selected ? [selected] : [];
  const positions = demo ? desk.account.positions : risk.flatMap(overview => overview.positions);
  const unrealized = empty || risk.length ? positions.reduce((sum, position) => sum.plus(position.unrealizedPnl), zero) : undefined;
  const isolatedMargin = positions.reduce((sum, position) =>
    position.leverage.type === 'isolated' ? sum.plus(position.marginUsed) : sum, zero);
  const sharedBalance = spotBalances ? decimal(spotBalances.find(balance => balance.coin === quote)?.total ?? '0') : undefined;
  const perpEquity = demo ? decimal(desk.account.balance) : !owner ? zero : decimal(account?.balance);
  const balance = shared ? sharedBalance : perpEquity && unrealized ? perpEquity.minus(unrealized) : undefined;
  const crossEquity = empty ? (demo ? perpEquity : zero) : unified ? sharedBalance?.minus(isolatedMargin) : decimal(selected?.crossEquity);
  const maintenance = empty ? zero : sumMetric(risk, 'maintenance');
  const notional = demo ? positions.filter(position => position.leverage.type === 'cross')
    .reduce((sum, position) => sum.plus(position.positionValue), zero) : !owner ? zero : sumMetric(risk, 'crossNotional');
  const maintenanceRatio = desk.accountMode === 'portfolioMargin' ? undefined : ratio(maintenance, crossEquity);
  const leverage = desk.accountMode === 'portfolioMargin' ? undefined : ratio(notional, crossEquity);

  return <section className="panel equity-panel" aria-label="账户权益">
    <div className="panel-head"><h2><Wallet size={15} /> 账户权益{dex && <small className="muted"> · {dex}</small>}</h2></div>
    {!demo && <div className="equity-actions">
      <Button type="primary" className="equity-deposit" icon={<ArrowDownToLine size={14} />} onClick={() => onFunding('deposit')}>存款</Button>
      <Button icon={<ArrowLeftRight size={13} />} onClick={() => owner ? setTransfer(true) : onConnect()}>合约 / 现货划转</Button>
      <Button icon={<ArrowUpFromLine size={14} />} onClick={() => onFunding('withdraw')}>提款</Button>
    </div>}
    <dl className="equity-details">
      <div><dt>{shared ? '统一账户估值' : '现货'}</dt><dd>{amountText(spot)}</dd></div>
      <div><dt>合约</dt><dd>{shared ? '共用资金' : !empty && perpEquity && quote === 'USDC'
        ? <span className="equity-live-value">$<EquityTicker amount={perpEquity.toFixed()} /></span>
        : amountText(perpEquity, quote)}</dd></div>
    </dl>
    <div className="equity-overview">
      <h3>合约概览</h3>
      <dl className="equity-details">
        <div><dt>{shared ? '共享保证金币种余额' : '余额'}</dt><dd>{amountText(balance, quote)}</dd></div>
        <div><dt>未实现盈亏</dt><dd className={unrealized?.gt(0) ? 'positive' : unrealized?.lt(0) ? 'negative' : undefined}>
          {amountText(unrealized, quote)}
        </dd></div>
        <div><dt title={shared ? '当前报价币的全仓维持保证金占可用全仓权益的比例' : '全仓维持保证金占全仓权益的比例'}>全仓保证金比率</dt>
          <dd className="equity-ratio">{maintenanceRatio ? numberText(maintenanceRatio.mul(100).toFixed()) + '%' : '—'}</dd></div>
        <div><dt>维持保证金</dt><dd>{amountText(maintenance, quote)}</dd></div>
        <div><dt>全仓账户杠杆</dt><dd>{leverage ? numberText(leverage.toFixed()) + '×' : '—'}</dd></div>
      </dl>
    </div>
    {transfer && owner && mode !== 'demo' && <Suspense fallback={null}>
      <AccountTransfer desk={desk} mode={mode} owner={owner} onClose={() => setTransfer(false)} />
    </Suspense>}
  </section>;
}

export function AccountTransfer({ desk, mode, owner, onClose, initialToPerp = true }: {
  desk: TradeDesk; mode: LiveMode; owner: Address; onClose: () => void; initialToPerp?: boolean;
}) {
  const [toPerp, setToPerp] = useState(initialToPerp);
  const [amount, setAmount] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const eligible = desk.accountMode === 'disabled';
  const deposit = desk.spot.data?.balances?.find(balance => balance.coin === 'USDC');
  const spotAvailable = deposit ? decimal(deposit.total)?.minus(deposit.hold) : desk.spot.data ? new Decimal(0) : undefined;
  const maximum = toPerp ? spotAvailable : desk.accountFresh ? decimal(desk.perpetualBalances.get('')?.available) : undefined;
  const value = /^\d{1,14}(?:\.\d{1,6})?$/.test(amount.trim()) ? decimal(amount.trim()) : undefined;
  const canSend = eligible && maximum !== undefined && Boolean(value?.gt(0) && value.lte(maximum));

  async function send() {
    if (inFlight.current || !canSend || !value) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      const { fetchAccountAbstraction, transferAccountUSDC } = await import('./hyperliquid');
      const provider = desk.getFundingProvider(owner);
      if (!provider) throw new Error('钱包已变更，请重新打开划转。');
      const current = await fetchAccountAbstraction(mode, owner, AbortSignal.timeout(8_000));
      const accounts = await provider.request({ method: 'eth_accounts' });
      if (desk.getFundingProvider(owner) !== provider || accounts[0]?.toLowerCase() !== owner.toLowerCase()) {
        throw new Error('钱包已变更，请重新打开划转。');
      }
      if (current !== 'disabled') throw new Error('当前账户模式不需要独立划转。');
      await transferAccountUSDC(mode, provider, owner, value.toFixed(), toPerp);
      desk.refreshWalletBalances();
      onClose();
    } catch (error) {
      setError(error instanceof Error && error.message.startsWith('钱包已变更') ? error.message
        : '划转未确认，请核对账户余额和资金流水后再重试。');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <TransferModal open centered width={400} title="合约与现货划转" okText="确认划转" cancelText="取消"
    onCancel={() => { if (!pending) onClose(); }} onOk={() => void send()} confirmLoading={pending}
    footer={eligible ? undefined : <Button onClick={onClose}>关闭</Button>} okButtonProps={{ disabled: !canSend }}>
    {eligible ? <div className="leverage-settings">
      <Segmented block value={toPerp ? 'perp' : 'spot'} onChange={next => {
        setToPerp(next === 'perp'); setAmount(''); setError(undefined);
      }} disabled={pending} options={[{ label: '现货 → 原生合约', value: 'perp' }, { label: '原生合约 → 现货', value: 'spot' }]} />
      <Input aria-label="划转金额" inputMode="decimal" prefix="划转金额" suffix="USDC" value={amount}
        maxLength={22} disabled={pending} onChange={event => setAmount(event.target.value)} />
      <span className="muted">可划转 {maximum === undefined ? '—' : numberText(maximum.toFixed(), 6)} USDC</span>
      {error && <Alert type="error" showIcon title={error} />}
    </div> : <p>{desk.accountMode === 'unifiedAccount' || desk.accountMode === 'portfolioMargin'
      ? '当前账户的现货与合约共享保证金余额。'
      : desk.abstraction.loading ? '正在读取账户模式。' : '当前账户模式暂不支持此划转。'}</p>}
  </TransferModal>;
}
