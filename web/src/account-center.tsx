import { lazy, Suspense, useMemo, useRef, useState, type MouseEventHandler } from 'react';
import { Button, Modal, Segmented, Table, Tabs, Tooltip } from 'antd';
import {
  ArrowDownToLine, ArrowRight, ArrowUpFromLine, BookOpenText, ChartNoAxesCombined, ChevronRight, CircleCheck, Coins,
  ClipboardList, Copy, Eye, EyeOff, FileClock, Layers3, RefreshCw, Timer, Wallet,
} from 'lucide-react';
import Decimal from 'decimal.js';
import { AccountHistoryChart } from './account-history-chart';
import AccountEvents from './account-events';
import { accountModeLabels, assetText, fundingRows, fundsHistoryRows, useAccountInfo } from './account-center-data';
import type { TradeDesk } from './desk';
import { EmptyState } from './empty-state';
import type { FundingView } from './funding';
import { fetchFundsHistory, fetchPortfolioHistory } from './hyperliquid';
import { numberText } from './market';
import { MobileBackBar, MobileRecord } from './mobile-terminal';
import { serviceFeePercent } from './service-fee';
import sproutMark from './sprout-mark.svg';
import accountSprout from './account-sprout.webp';
import type { Market, Mode } from './types';
import './account-center.css';

const AccountTable = lazy(() => import('./account-table'));
const ranges = [{ label: '24 小时', value: 'day' }, { label: '7 天', value: 'week' },
  { label: '30 天', value: 'month' }, { label: '全部', value: 'allTime' }] as const;
const metrics = [{ label: '账户价值', value: 'value' }, { label: '累计盈亏', value: 'pnl' }] as const;
const contractTabs = [{ label: '资产', value: 'assets' }, { label: '持仓', value: 'positions' },
  { label: '当前委托', value: 'orders' }, { label: '成交记录', value: 'fills' }] as const;
const ledgerDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const emptySeries: [number, string][] = [];

type Props = {
  mobile?: boolean;
  mode: Mode; desk: TradeDesk; markets: Market[]; eventsAvailable: boolean;
  onConnect: () => void; canConnect: boolean; onFunding: (view: FundingView) => void; followPageLink: MouseEventHandler<HTMLElement>;
};
type DetailsTab = 'funding' | 'contracts' | 'events' | 'spot' | 'ledger';
type ContractTab = (typeof contractTabs)[number]['value'];

export default function AccountCenter({ mobile, mode, desk, markets, eventsAvailable, onConnect, canConnect, onFunding, followPageLink }: Props) {
  const [phoneDetail, setPhoneDetail] = useState<DetailsTab | 'performance'>();
  const [accountTab, setAccountTab] = useState<DetailsTab>('funding');
  const [contractTab, setContractTab] = useState<ContractTab>('assets');
  const [range, setRange] = useState<(typeof ranges)[number]['value']>('week');
  const [metric, setMetric] = useState<(typeof metrics)[number]['value']>('value');
  const [hidden, setHidden] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const details = useRef<HTMLElement>(null);
  const owner = desk.address;
  const demo = mode === 'demo';
  const connected = demo ? desk.demoActive : Boolean(owner);
  const funding = desk.spot;
  const abstraction = desk.abstraction;
  const history = useAccountInfo(mode, owner, fetchPortfolioHistory, 60_000, refresh);
  const fundsHistory = useAccountInfo(mode, accountTab === 'ledger' ? owner : undefined, fetchFundsHistory, 60_000, refresh);
  const accountMode = desk.accountMode;
  const sharedMargin = accountMode === 'unifiedAccount' || accountMode === 'portfolioMargin';
  const holdings = useMemo(() => fundingRows(funding.data, accountMode), [funding.data, accountMode]);
  const ledger = useMemo(() => fundsHistoryRows(fundsHistory.data), [fundsHistory.data]);
  const selectedPeriod = history.data?.find(([name]) => name === range)?.[1];
  const recentValue = history.data?.find(([name]) => name === 'day')?.[1].accountValueHistory.at(-1)
    ?? history.data?.find(([name]) => name === 'allTime')?.[1].accountValueHistory.at(-1);
  const lastValue = demo && connected ? desk.account.balance : recentValue?.[1];
  const firstPnl = selectedPeriod?.pnlHistory[0]?.[1];
  const lastPnl = selectedPeriod?.pnlHistory.at(-1)?.[1];
  const pnl = firstPnl !== undefined && lastPnl !== undefined ? new Decimal(lastPnl).minus(firstPnl) : undefined;
  const series = (metric === 'value' ? selectedPeriod?.accountValueHistory : selectedPeriod?.pnlHistory) ?? emptySeries;
  const cashUSDC = funding.data ? funding.data.balances.find(balance => 'token' in balance && balance.token === 0)?.total ?? '0' : undefined;
  const contractUSDC = desk.accountFresh ? desk.perpetualBalances.get('')?.balance : undefined;
  const copied = owner && copyStatus === owner;
  const valueText = (value?: string) => hidden ? '••••' : assetText(value);
  const usd = (value?: string) => hidden ? '••••' : value === undefined ? '—' : '$' + numberText(value);
  const tableProps = { size: 'small', className: 'account-table', scroll: { x: 'max-content' },
    pagination: { pageSize: 8, hideOnSinglePage: true, showSizeChanger: false } } as const;

  function showDetails(tab: DetailsTab, contract?: ContractTab) {
    setAccountTab(tab);
    if (contract) setContractTab(contract);
    if (mobile) { openPhoneDetail(tab); return; }
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    requestAnimationFrame(() => {
      details.current?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
      details.current?.scrollIntoView({ block: 'start', behavior });
    });
  }

  function openPhoneDetail(page?: DetailsTab | 'performance') {
    setPhoneDetail(page);
    window.scrollTo(0, 0);
  }

  async function copyAddress() {
    if (!owner) return;
    try {
      await navigator.clipboard.writeText(owner);
      setCopyStatus(owner);
    } catch { setCopyStatus('error'); }
  }

  const fundingTable = !connected ? <EmptyState icon={Wallet} title={demo ? '启动模拟交易后查看资产' : '连接钱包后查看资产'} />
    : hidden ? <EmptyState icon={EyeOff} title="资产数据已隐藏" />
    : demo ? <EmptyState icon={Wallet} title="模拟资金在合约账户中"
      action={<Button onClick={() => showDetails('contracts', 'assets')}>查看合约账户</Button>} />
    : !funding.data ? <EmptyState icon={Wallet} loading={funding.loading}
      title={funding.failed ? '余额读取失败，请刷新重试' : '正在加载链上交易余额'} />
    : mobile ? holdings.length
      ? <div className="phone-records">{holdings.map(row => <MobileRecord key={row.key} title={row.coin}
        fields={[[ '总余额', valueText(row.total) ], [ '占用', valueText(row.hold) ], [ '可用余额', valueText(row.available) ]]} />)}</div>
      : <EmptyState icon={Coins} title="暂无链上交易余额" />
    : <Table<(typeof holdings)[number]> {...tableProps} rowKey="key" dataSource={holdings}
      locale={{ emptyText: <EmptyState icon={Coins} title="暂无链上交易余额" variant="table" /> }} columns={[
      { title: '币种', dataIndex: 'coin', render: (symbol: string) => <span className="account-asset-name">
        <i aria-hidden="true"><Coins size={13} /></i><strong>{symbol}</strong>
      </span> },
      { title: '总余额', dataIndex: 'total', align: 'right', render: valueText },
      { title: '占用', dataIndex: 'hold', align: 'right', render: valueText },
      { title: '可用余额', dataIndex: 'available', align: 'right', render: valueText },
    ]} />;

  const contractBalances = demo ? [{ id: 'demo', market: '模拟永续', quote: 'USDC', balance: desk.account.balance, available: desk.account.available }]
    : [...desk.perpetualBalances].map(([dex, balances]) => ({
      id: dex, market: dex || '原生永续', quote: dex ? markets.find(market => market.dex === dex)?.quote ?? '—' : 'USDC', ...balances,
    })).filter(balance => balance.id === '' || Number(balance.balance) !== 0 || Number(balance.available) !== 0);

  const contractContent = <>
    <div className="account-detail-toolbar"><Segmented options={[...contractTabs]} value={contractTab}
      onChange={setContractTab} aria-label="合约账户明细" /></div>
    {!connected ? <EmptyState icon={Wallet} title={demo ? '启动模拟交易后查看合约账户' : '连接钱包后查看合约账户'} />
      : hidden ? <EmptyState icon={EyeOff} title="资产数据已隐藏" />
      : contractTab !== 'assets' ? !desk.accountFresh && desk.account[contractTab].length === 0
        ? <EmptyState title="正在同步合约账户" loading />
        : <Suspense fallback={<EmptyState title="正在加载账户明细" loading />}>
          <AccountTable tab={contractTab} desk={desk} markets={markets} readOnly mobile={mobile} />
        </Suspense>
        : sharedMargin ? <EmptyState icon={Wallet} title="合约与现货共享资金"
          description={accountModeLabels[accountMode] + '的余额在资金账户中显示。'}
          action={<Button onClick={() => setAccountTab('funding')}>查看链上交易余额</Button>} />
        : !demo && accountMode !== 'disabled' ? <EmptyState icon={Wallet} loading={abstraction.loading}
          title={abstraction.loading ? '正在识别账户模式' : '请在资金账户查看链上交易余额'} />
        : !desk.accountFresh ? <EmptyState title="正在同步合约账户" loading />
        : mobile ? contractBalances.length
          ? <div className="phone-records">{contractBalances.map(row => <MobileRecord key={row.id} title={row.market}
            fields={[[ '保证金币种', row.quote ], [ '账户权益', valueText(row.balance) ], [ '可用保证金', valueText(row.available) ]]} />)}</div>
          : <EmptyState icon={Coins} title="暂无合约资产" />
        : <Table<(typeof contractBalances)[number]> {...tableProps} rowKey="id" dataSource={contractBalances}
          locale={{ emptyText: <EmptyState icon={Coins} title="暂无合约资产" variant="table" /> }} columns={[
          { title: '合约市场', dataIndex: 'market' }, { title: '保证金币种', dataIndex: 'quote' },
          { title: '账户权益', dataIndex: 'balance', align: 'right', render: valueText },
          { title: '可用保证金', dataIndex: 'available', align: 'right', render: valueText },
        ]} />}
  </>;

  const ledgerContent = !connected ? <EmptyState icon={Wallet} title="连接钱包后查看资金流水" />
    : hidden ? <EmptyState icon={EyeOff} title="资产数据已隐藏" />
    : !fundsHistory.data ? <EmptyState icon={FileClock} loading={fundsHistory.loading}
      title={fundsHistory.failed ? '资金流水读取失败，请刷新重试' : '正在加载资金流水'} />
    : mobile ? ledger.length
      ? <div className="phone-records">{ledger.map(row => <MobileRecord key={row.id} title={row.label} status={ledgerDate.format(row.time)}
        fields={[[ '币种', row.coin ], [ '金额', valueText(row.value) ]]} />)}</div>
      : <EmptyState icon={FileClock} title="近 30 天暂无资金流水" />
    : <Table<(typeof ledger)[number]> {...tableProps} rowKey="id" dataSource={ledger}
      locale={{ emptyText: <EmptyState icon={FileClock} title="近 30 天暂无资金流水" variant="table" /> }} columns={[
      { title: '时间', dataIndex: 'time', render: (time: number) => ledgerDate.format(time) },
      { title: '类型', dataIndex: 'label', render: (value: string) => <span className="account-ledger-type">{value}</span> },
      { title: '币种', dataIndex: 'coin' },
      { title: '金额', dataIndex: 'value', align: 'right', render: valueText },
    ]} />;

  const performance = <section className="panel account-performance" aria-labelledby="account-performance-title">
    <div className="account-performance-head">
      <h2 id="account-performance-title"><span className="account-section-icon" aria-hidden="true"><ChartNoAxesCombined size={18} /></span>账户走势</h2>
      <Segmented className="account-ranges" options={[...ranges]} value={range} onChange={setRange} aria-label="走势时间范围" />
    </div>
    <dl className="account-stats">
      <div><dt>期末账户价值</dt><dd>{usd(selectedPeriod?.accountValueHistory.at(-1)?.[1])}</dd></div>
      <div><dt>期间净盈亏</dt><dd className={hidden || !pnl || pnl.isZero() ? undefined : pnl.isNegative() ? 'negative' : 'positive'}>
        {hidden ? '••••' : !pnl ? '—' : (pnl.isNegative() ? '−$' : pnl.isZero() ? '$' : '+$') + numberText(pnl.abs().toFixed())}</dd></div>
      <div><dt>期间成交额</dt><dd>{usd(selectedPeriod?.vlm)}</dd></div>
    </dl>
    <div className="account-chart-card">
      <div className="account-chart-controls"><Segmented options={[...metrics]} value={metric} onChange={setMetric} aria-label="走势指标" /></div>
      <div className="account-chart-surface">
        {!connected ? <EmptyState variant="chart" icon={ChartNoAxesCombined}
          title={demo ? '启动模拟交易后查看账户' : '连接钱包后查看账户走势'} />
          : hidden ? <EmptyState variant="chart" icon={EyeOff} title="资产数据已隐藏" />
          : demo ? <EmptyState variant="chart" icon={ChartNoAxesCombined} title="模拟账户暂无历史走势" />
          : history.loading ? <EmptyState variant="chart" title="正在加载走势" loading />
          : history.failed && !history.data ? <EmptyState variant="chart" icon={ChartNoAxesCombined} title="走势读取失败，请刷新重试" />
          : <AccountHistoryChart key={range + metric} series={series} label={metric === 'value' ? '账户价值走势' : '累计盈亏走势'} />}
      </div>
    </div>
  </section>;
  const eventDetails = !demo && <AccountEvents key={mode + '/' + (owner ?? '')} mobile={mobile} mode={mode} owner={owner}
    getProvider={desk.getFundingProvider} onConnect={onConnect} canConnect={canConnect}
    hidden={hidden} revision={refresh} followPageLink={followPageLink} />;
  const ledgerDetails = <>
    <div className="account-funding-ledger-heading">
      <h3 className="account-funding-label">链上资金流水 <span className="account-ledger-period">近 30 天</span></h3>
      <Button onClick={() => onFunding('history')}>充提进度</Button>
    </div>
    {ledgerContent}
  </>;
  const rules = showRules && <Modal title="交易说明" className="service-fee-dialog" open onCancel={() => setShowRules(false)} footer={null}>
    <p>委托由外部链上交易协议撮合和结算，资产归属于所连接的钱包对应的链上交易账户。</p>
    <p>{desk.serviceFee ? 'Sprout 服务费按实际成交金额收取 ' + serviceFeePercent(desk.serviceFee) + '，基础交易费另计。'
      : desk.serviceFee === null ? '当前免收 Sprout 服务费，基础交易费按协议结算。' : '当前费率配置暂不可用。'}</p>
  </Modal>;

  if (mobile) {
    const detailTitles = {
      contracts: contractTab === 'positions' ? '永续持仓' : contractTab === 'fills' ? '成交历史' : '永续账户',
      events: '事件合约账户', ledger: '资金流水', funding: '钱包资产', performance: '账户走势', spot: '现货账户',
    };
    const detailViews = { contracts: contractContent, events: eventDetails, ledger: ledgerDetails, funding: fundingTable, performance, spot: null };
    const rows = [
      { label: '永续持仓', Icon: Layers3, open: () => showDetails('contracts', 'positions') },
      ...(!demo && eventsAvailable ? [{ label: '事件合约账户', Icon: Timer, open: () => showDetails('events') }] : []),
      { label: '成交历史', Icon: ClipboardList, open: () => showDetails('contracts', 'fills') },
      ...(!demo ? [{ label: '资金流水', Icon: FileClock, open: () => showDetails('ledger') }] : []),
      { label: '钱包资产', Icon: Coins, open: () => showDetails('funding') },
      { label: '账户走势', Icon: ChartNoAxesCombined, open: () => openPhoneDetail('performance') },
      ...(!demo ? [{ label: '交易说明', Icon: BookOpenText, open: () => setShowRules(true) }] : []),
    ];
    return <main id="account" className="phone-screen phone-account">
      {phoneDetail ? <>
        <MobileBackBar title={detailTitles[phoneDetail]} onBack={() => openPhoneDetail()} />
        <div className="phone-account-detail">{detailViews[phoneDetail]}</div>
      </> : <>
        <header className="phone-account-heading">
          <h1>我的</h1>
          {!demo && connected && <Button type="text" icon={<RefreshCw size={16} />} aria-label="刷新资产数据"
            onClick={() => { setRefresh(value => value + 1); desk.refreshWalletBalances(); }} />}
        </header>
        <section className="phone-account-summary" aria-label="账户权益">
          {connected ? <div className="phone-wallet-line">
            <Wallet size={15} aria-hidden />
            <span>{owner ? <code title={owner}>{owner.slice(0, 8)}…{owner.slice(-6)}</code> : '模拟账户已启用'}</span>
            {owner && <Button type="text" icon={copied ? <CircleCheck size={14} /> : <Copy size={14} />} aria-label="复制钱包地址"
              onClick={() => void copyAddress()} />}
            <span className="sr-only" role="status">{copied ? '钱包地址已复制' : copyStatus === 'error' ? '复制失败' : ''}</span>
          </div> : <Button type="text" className="phone-wallet-line" icon={<Wallet size={15} />} disabled={!canConnect} onClick={onConnect}>
            {demo ? '启动模拟交易' : '连接钱包'} <ChevronRight size={15} />
          </Button>}
          <div className="phone-equity-label">{demo ? '模拟账户权益' : '链上交易资产估值'}
            <Button type="text" icon={hidden ? <EyeOff size={15} /> : <Eye size={15} />}
              aria-label={hidden ? '显示资产金额' : '隐藏资产金额'} onClick={() => setHidden(value => !value)} />
          </div>
          <strong className="phone-equity-value">{valueText(lastValue)}{!hidden && lastValue !== undefined && <small> {demo ? 'USDC' : 'USD'}</small>}</strong>
          {!demo && <div className="phone-account-funding">
            <Button type="primary" icon={<ArrowDownToLine size={15} />} onClick={() => onFunding('deposit')}>存入</Button>
            <Button icon={<ArrowUpFromLine size={15} />} onClick={() => onFunding('withdraw')}>提取</Button>
          </div>}
        </section>
        <div className="phone-account-menu" aria-label="账户明细">
          {rows.map(({ label, Icon, open }) => <button type="button" key={label} onClick={open}>
            <Icon size={16} aria-hidden /><span>{label}</span><ChevronRight size={15} aria-hidden />
          </button>)}
        </div>
      </>}
      {rules}
    </main>;
  }

  return <main id="account" className="account-center">
    <header className="account-page-title">
      <h1>个人中心</h1>
      <div className="account-page-actions">
        {!demo && eventsAvailable && <Button icon={<Timer size={15} />} onClick={() => showDetails('events')}>事件合约账户</Button>}
        {!demo && connected && <Tooltip title="刷新资产数据"><Button icon={<RefreshCw size={15} />}
          aria-label="刷新资产数据" onClick={() => { setRefresh(value => value + 1); desk.refreshWalletBalances(); }} /></Tooltip>}
        {!demo && <Button type="text" icon={<BookOpenText size={15} />} onClick={() => setShowRules(true)}>交易说明</Button>}
        {!demo && <Button className="account-ledger-shortcut" icon={<FileClock size={15} />} onClick={() => showDetails('ledger')}>
          资金流水
        </Button>}
      </div>
    </header>

    <div className="account-overview-grid">
      <section className="panel account-identity" aria-labelledby="account-overview-title">
        <div className="account-hero">
          <div className="account-hero-visual" aria-hidden="true">
            <img className="account-hero-art" src={accountSprout} alt="" width={700} height={700} decoding="async" />
          </div>
          <div className="account-hero-content">
            <div className="account-wallet-id">
              <span className="account-wallet-mark"><img src={sproutMark} alt="" width={28} height={28} /></span>
              <div className="account-wallet-copy">
                <h2 id="account-overview-title">{demo ? '模拟账户' : '资产总览'}</h2>
                {owner ? <div className="account-address">
                  <code title={owner}>{owner.slice(0, 8)}…{owner.slice(-6)}</code>
                  <Tooltip title={copied ? '已复制' : '复制钱包地址'}><Button type="text" icon={copied ? <CircleCheck size={13} /> : <Copy size={13} />}
                    aria-label="复制钱包地址" onClick={() => void copyAddress()} /></Tooltip>
                </div> : <span className="account-wallet-status" data-connected={connected}>
                  {connected ? '已启用' : demo ? '未启用' : '钱包未连接'}
                </span>}
                <span className="sr-only" role="status">{copied ? '钱包地址已复制' : copyStatus === 'error' ? '复制失败' : ''}</span>
              </div>
              {accountMode && <span className="account-mode-tag">{accountModeLabels[accountMode]}</span>}
            </div>
            <div className="account-net-worth">
              <div className="account-net-label">{demo ? '模拟账户权益' : '链上交易资产估值'}
                <Tooltip title={hidden ? '显示资产金额' : '隐藏资产金额'}>
                  <Button type="text" icon={hidden ? <EyeOff size={15} /> : <Eye size={15} />}
                    aria-label={hidden ? '显示资产金额' : '隐藏资产金额'} onClick={() => setHidden(value => !value)} />
                </Tooltip>
              </div>
              <strong className="account-net-number">{usd(lastValue)}</strong>
            </div>
            <div className="account-funding-actions">
              {!connected && <Button type="primary" icon={<Wallet size={15} />} disabled={!canConnect} onClick={onConnect}>
                {demo ? '启动模拟交易' : '连接钱包'}
              </Button>}
              {!demo && <>
                <Button type={connected ? 'primary' : 'default'} icon={<ArrowDownToLine size={15} />} onClick={() => onFunding('deposit')}>存入保证金</Button>
                <Button icon={<ArrowUpFromLine size={15} />} onClick={() => onFunding('withdraw')}>提取 USDC</Button>
              </>}
            </div>
          </div>
        </div>
        <div className="account-summary">
          <dl className="account-balance-rows">
            {!demo && <div><dt>{sharedMargin ? '统一账户 USDC' : '链上现货 USDC'}</dt><dd>{valueText(cashUSDC)}</dd></div>}
            {(accountMode === 'disabled' || demo) && <div><dt>原生永续权益</dt><dd>
              {valueText(demo ? (connected ? desk.account.balance : undefined) : contractUSDC)}</dd></div>}
          </dl>
          <div className="account-trade-shortcuts">
            {([{ tab: 'positions', label: '持仓', icon: Layers3 }, { tab: 'orders', label: '当前委托', icon: ClipboardList }] as const)
              .map(({ tab, label, icon: Icon }) => <button type="button" key={tab} className="account-trade-shortcut"
                onClick={() => showDetails('contracts', tab)}>
              <Icon size={15} aria-hidden="true" />
              <span>{label}</span>
              <strong>{connected && desk.accountFresh ? desk.account[tab].length : '—'}</strong>
              <ArrowRight size={14} aria-hidden="true" />
            </button>)}
          </div>
        </div>
      </section>

      {performance}
    </div>

    <section className="panel account-details" ref={details} aria-labelledby="account-details-title">
      <h2 id="account-details-title" tabIndex={-1}><span className="account-section-icon" aria-hidden="true"><Layers3 size={18} /></span>资产与流水</h2>
      <Tabs className="view-tabs" activeKey={accountTab} onChange={tab => setAccountTab(tab as DetailsTab)} destroyOnHidden items={[
        { key: 'funding', label: '资金账户', icon: <Wallet size={15} aria-hidden="true" />, children: <>
          <div className="account-funding-status"><span><Wallet size={15} aria-hidden="true" /> Sprout 资金账户</span><span>待开通</span></div>
          {!demo && <h3 className="account-funding-label">{sharedMargin ? '链上交易余额 · 共享保证金' : '链上现货余额'}</h3>}
          {fundingTable}
        </> },
        { key: 'contracts', label: '合约账户', icon: <Layers3 size={15} aria-hidden="true" />, children: contractContent },
        ...(!demo && eventsAvailable ? [{
          key: 'events', label: '事件合约', icon: <Timer size={15} aria-hidden="true" />,
          children: eventDetails,
        }] : []),
        { key: 'spot', label: '现货账户', icon: <Coins size={15} aria-hidden="true" />,
          children: <EmptyState icon={Coins} title="Sprout 现货交易待开通" /> },
        ...(!demo ? [{ key: 'ledger', label: '资金流水', icon: <FileClock size={15} aria-hidden="true" />, children: ledgerDetails }] : []),
      ]} />
    </section>
    {rules}
  </main>;
}
