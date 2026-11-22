import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Button, ConfigProvider, Dropdown, Layout, theme, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { CandlestickChart, ChartNoAxesCombined, ChevronDown, CircleUserRound, Timer, Wallet } from 'lucide-react';
import { PublicPushProvider } from './public-push';
import { PriceChart } from './chart';
import { createCandleStream } from './chart-feed';
import { useTradeDesk } from './desk';
import type { FundingView } from './funding';
import { marketBase, marketQuote, numberText, useMarkets } from './market';
import { createMarketFeed, useMarketFeed, useMarketSlice, type MarketFeed } from './market-feed';
import { MarketPicker } from './market-picker';
import { MarketStrip } from './market-strip';
import { marketSection } from './market-sections';
import { DEFAULT_SLIPPAGE } from './order';
import { OrderBook } from './orderbook';
import { AccountEquity } from './account-equity';
import { Portfolio } from './portfolio';
import { Ticket } from './ticket';
import { useMotion } from './trading-motion';
import { NETWORK_LABELS, type Draft, type LiveMode, type Position, type SymbolName } from './types';
import { useTradingConfig } from './service-fee';
import sproutMark from './sprout-mark.svg';
import type { WalletConnection } from './wallet';
import { Workspace } from './workspace';
import { EmptyState } from './empty-state';
import { SproutIndicator } from './sprout-loading';
import { eventRequest, EventRequestError, type EventMarkets, type EventNamespace } from './event-contracts-api';
import { useTerminalNavigation } from './terminal-navigation';
import { useMobileKeyboard, useMobileTerminal } from './mobile-terminal';
import { MobileTrade, type MobileTradeView } from './mobile-trade';

const WalletDialog = lazy(() => import('./wallet-dialog').then(({ WalletDialog }) => ({ default: WalletDialog })));
const AccountCenter = lazy(() => import('./account-center'));
const FundingDialog = lazy(() => import('./funding-dialog'));
const NoticeCenter = lazy(() => import('./notice-center'));
const EventContracts = lazy(() => import('./event-contracts'));
const Predictions = lazy(() => import('./predictions'));

const freshDraft: Draft = { side: 'buy', kind: 'market', price: '', size: '', slippage: DEFAULT_SLIPPAGE, reduceOnly: false };
const dropdownCorners = { borderRadius: 8, borderRadiusSM: 8, borderRadiusLG: 8 };
const terminalTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    fontFamily: 'var(--ui-font)', fontFamilyCode: 'var(--numeric-font)', fontSize: 13,
    colorPrimary: '#35d5a1', colorPrimaryHover: '#78e7c1', colorPrimaryActive: '#2eb88c',
    colorPrimaryBg: '#142b24', colorPrimaryBgHover: '#1c3d32', colorPrimaryBorder: '#377460', colorPrimaryBorderHover: '#56c7a1',
    colorLink: '#78e7c1', colorLinkHover: '#a1efd3', colorSuccess: '#35d5a1', colorError: '#fa7989',
    controlOutline: '#35d5a142', controlItemBgHover: '#142b24', controlItemBgActive: '#1c3d32', controlItemBgActiveHover: '#245040',
    colorBgBase: '#0b1016', colorBgLayout: '#0b1016', colorBgContainer: '#10161d', colorBgElevated: '#182431',
    colorText: '#e6edf4', colorTextSecondary: '#bbc8d5', colorTextTertiary: '#95a5b5',
    colorTextPlaceholder: '#8092a5', colorBorder: '#293946', colorBorderSecondary: '#202b36',
    borderRadius: 16, borderRadiusSM: 16, borderRadiusLG: 16, borderRadiusOuter: 16,
    padding: 12, paddingSM: 12, paddingMD: 12, paddingLG: 12,
    paddingContentHorizontal: 12, paddingContentHorizontalSM: 12, paddingContentHorizontalLG: 12,
  },
  components: {
    Layout: { headerBg: '#0d131b', footerBg: '#0b1016', headerPadding: 0, footerPadding: 0 },
    Button: {
      primaryColor: '#08241c', primaryShadow: 'none', defaultShadow: 'none', dangerShadow: 'none',
      defaultHoverColor: '#a1efd3', defaultHoverBg: '#142b24', defaultHoverBorderColor: '#56c7a1', textHoverBg: '#142b24',
    },
    Select: {
      ...dropdownCorners,
      optionHeight: 28, optionLineHeight: '20px', optionPadding: '4px 10px',
      optionActiveBg: '#142b24', optionSelectedBg: '#1c3d32',
      optionSelectedColor: '#a1efd3', optionSelectedFontWeight: 500,
    },
    Dropdown: dropdownCorners,
    Input: { colorBgContainer: '#121a23', activeShadow: '0 0 0 2px #35d5a126' },
    InputNumber: {
      ...dropdownCorners, colorBgContainer: '#121a23', colorBgContainerDisabled: '#121a23',
      colorTextDisabled: '#899eaa', hoverBorderColor: '#56c7a1', activeBorderColor: '#35d5a1',
      activeShadow: '0 0 0 2px #35d5a126',
    },
    Slider: {
      railSize: 3, dotSize: 6, railBg: '#263a37', railHoverBg: '#355248',
      trackBg: '#35d5a1', trackHoverBg: '#78e7c1', trackBgDisabled: '#36524a',
      handleColor: '#35d5a1', handleActiveColor: '#78e7c1', handleActiveOutlineColor: '#35d5a12e',
      handleColorDisabled: '#59766d', dotBorderColor: '#45685d', dotActiveBorderColor: '#35d5a1',
    },
    Tooltip: { ...dropdownCorners, colorBgSpotlight: '#1c3d32', colorTextLightSolid: '#e6edf4', maxWidth: 250 },
    Segmented: {
      trackBg: '#121a23', itemColor: '#95a5b5', itemSelectedBg: '#1c3d32', itemSelectedColor: '#a1efd3',
      itemHoverBg: '#142b24', itemHoverColor: '#78e7c1', itemActiveBg: '#1c3d32',
    },
    Tabs: {
      horizontalMargin: '0', horizontalItemPaddingSM: '10px 1px', horizontalItemGutter: 12,
      itemColor: '#9aaab9', itemHoverColor: '#78e7c1', itemSelectedColor: '#a1efd3', itemActiveColor: '#35d5a1', inkBarColor: '#35d5a1',
    },
    Table: { headerBg: '#141e27', headerColor: '#95a5b5', rowHoverBg: '#142b24', cellPaddingBlockSM: 4, cellPaddingInlineSM: 12 },
    Modal: { contentBg: '#182431', headerBg: '#182431' },
  },
};
export function App() {
  const motion = useMotion();
  const catalog = useMarkets();
  return <ConfigProvider locale={zhCN} componentSize="small" theme={terminalTheme}
    renderEmpty={component => <EmptyState title={component === 'Table' ? '暂无记录' : '暂无可选内容'}
      variant={component === 'Table' ? 'table' : 'compact'} />}
    spin={{ indicator: <SproutIndicator size={28} /> }}
    button={{ autoInsertSpace: false, loadingIcon: <SproutIndicator size={20} /> }} wave={{ disabled: !motion }}>
    <PublicPushProvider key={catalog.mode} mode={catalog.mode !== 'demo' && !catalog.loading ? catalog.mode : undefined}>
      <TradeTerminal motion={motion} catalog={catalog} />
    </PublicPushProvider>
  </ConfigProvider>;
}

function TradeTerminal({ motion, catalog }: { motion: boolean; catalog: ReturnType<typeof useMarkets> }) {
  const { markets, mode, loading } = catalog;
  const { page, search, followPageLink } = useTerminalNavigation();
  const mobile = useMobileTerminal();
  const keyboardOpen = useMobileKeyboard(mobile);
  const [mobileView, setMobileView] = useState<MobileTradeView>('trade');
  const accountPage = page === 'account';
  const eventPage = page === 'events';
  const predictionPage = page === 'predictions';
  const tradePage = page === 'trade';
  const [eventsAvailable, setEventsAvailable] = useState<boolean>();
  const [cashNetwork, setCashNetwork] = useState<LiveMode>();
  const [eventNamespace, setEventNamespace] = useState<EventNamespace>('events');
  const [selection, setSelection] = useState<SymbolName>('BTC');
  const [candleStream] = useState(createCandleStream);
  const market = markets.find(m => m.symbol === selection) ?? markets.find(m => marketSection(m));
  const [feed] = useState(createMarketFeed);
  useMarketFeed(mode, tradePage ? market?.symbol : undefined, candleStream, feed);
  const [fundingRefresh, setFundingRefresh] = useState(0);
  const tradingConfig = useTradingConfig(mode, fundingRefresh);
  const desk = useTradeDesk(mode, tradePage ? market : undefined, tradingConfig?.fee, !loading);
  const [fundingView, setFundingView] = useState<FundingView>();
  const [draft, setDraft] = useState(freshDraft);
  const [walletMenu, setWalletMenu] = useState(false);
  const [walletDialog, setWalletDialog] = useState<'closed' | 'open'>();
  const [walletAttempt, setWalletAttempt] = useState<string>();
  const live = mode !== 'demo';
  const networkLabel = live ? NETWORK_LABELS[mode] : undefined;
  const connected = live ? Boolean(desk.address) : desk.demoActive;
  const address = desk.address ? desk.address.slice(0, 6) + '…' + desk.address.slice(-4) : '模拟账户';
  const current = market?.symbol;
  const quote = marketQuote(market);

  useEffect(() => {
    if (!live || loading) return;
    const controller = new AbortController();
    void eventRequest<EventMarkets>('/markets', { signal: controller.signal }).then(state => {
      if (!controller.signal.aborted && Array.isArray(state.markets)) setEventsAvailable(true);
    }).catch(error => {
      if (!controller.signal.aborted && error instanceof EventRequestError && error.status === 404) setEventsAvailable(false);
    });
    void eventRequest<EventMarkets>('/markets', { signal: controller.signal, namespace: 'real-events' }).then(state => {
      if (!controller.signal.aborted) setCashNetwork(state.cashNetwork);
    }).catch(error => {
      if (!controller.signal.aborted && error instanceof EventRequestError && error.status === 404) setCashNetwork(undefined);
    });
    return () => controller.abort();
  }, [live, loading]);

  const cashAvailable = Boolean(live && cashNetwork === mode);
  const activeEventNamespace = cashAvailable && (eventsAvailable === false || eventNamespace === 'real-events') ? 'real-events' : 'events';

  const select = useCallback((symbol: SymbolName) => {
    if (symbol === current) return;
    setSelection(symbol);
    setDraft(freshDraft);
  }, [current]);

  useEffect(() => { if (!tradePage) setMobileView('trade'); }, [tradePage]);

  function selectMobileView(view: MobileTradeView) {
    if (view === mobileView) return;
    setMobileView(view);
    window.scrollTo(0, 0);
  }

  function prepareClose(position: Position) {
    const target = markets.find(item => item.symbol === position.coin);
    if (!target) return;
    setSelection(target.symbol);
    const short = position.szi.startsWith('-');
    setDraft({ ...freshDraft, kind: 'market', side: short ? 'buy' : 'sell', size: short ? position.szi.slice(1) : position.szi, reduceOnly: true });
    document.getElementById('order-form')?.scrollIntoView?.({
      behavior: motion ? 'smooth' : 'instant', block: mobile ? 'start' : 'nearest',
    });
  }

  function openWallet() {
    if (!live) {
      void desk.connect();
      return;
    }
    setWalletAttempt(undefined);
    setWalletDialog('open');
  }

  function openFunding(view: FundingView) {
    if (!live) return;
    if (view !== 'history') setFundingRefresh(value => value + 1);
    setFundingView(view);
    if (!desk.address) openWallet();
  }

  function disconnectWallet() {
    setFundingView(undefined);
    desk.disconnect();
    if (live) void fetch('/v1/session/logout', { method: 'POST', credentials: 'same-origin', keepalive: true }).catch(() => {});
  }

  async function chooseWallet(connection: WalletConnection) {
    if (desk.busy) return;
    setWalletAttempt(connection.connector.uid);
    if (await desk.connect(connection)) setWalletDialog('closed');
  }

  const canConnect = !desk.busy && (tradePage ? markets.length > 0 : !loading);
  const walletButton = <Button className="wallet-button" disabled={!canConnect}
    aria-haspopup={connected ? 'menu' : live ? 'dialog' : undefined} aria-expanded={connected ? walletMenu : live ? walletDialog === 'open' : undefined}
    icon={<Wallet size={15} />} onClick={connected ? undefined : openWallet}>
    {connected ? address : desk.restoringWallet ? '正在恢复钱包' : live ? '连接钱包' : '启动模拟交易'}{connected && <ChevronDown size={13} />}
  </Button>;

  const picker = <MarketPicker mode={mode} market={market} markets={markets} loading={loading} onSelect={select} />;
  const chart = <PriceChart mobile={mobile} visible={!mobile || mobileView === 'chart'} market={market} markets={markets} stream={candleStream} mode={mode} catalogLoading={loading} />;
  const book = <OrderBook key={'book-' + current} mobile={mobile} symbol={current} base={market ? marketBase(market) : '—'} quote={quote}
    mode={mode} feed={feed} sizeDecimals={market?.szDecimals} onPrice={price => setDraft(old => ({ ...old, price, kind: 'limit' }))} />;
  const ticket = <Ticket key={'ticket-' + current} mobile={mobile} market={market} mode={mode} desk={desk} onConnect={openWallet}
    draft={draft} setDraft={setDraft} feed={feed} />;
  const portfolio = <Portfolio desk={desk} mode={mode} markets={markets} onClose={prepareClose} onConnect={openWallet}
    canConnect={canConnect} mobile={mobile} currentSymbol={current} />;

  return <Layout className={'terminal-layout' + (accountPage ? ' account-layout' : '') + (predictionPage ? ' prediction-layout' : '')}
    data-keyboard-open={keyboardOpen || undefined}>
    <Layout.Header className="masthead">
      <div className="header-inner">
        <a className="brand" href="/trade" onClick={followPageLink} aria-label="Sprout Perps · 永续交易">
          <img className="brand-mark" src={sproutMark} alt="" width={36} height={36} />
          <span className="brand-word"><strong>Sprout</strong></span>
        </a>
        <nav className="nav terminal-nav" aria-label="交易导航">
          <a href="/trade" onClick={followPageLink} aria-label="永续交易" aria-current={tradePage ? 'page' : undefined}>
            <CandlestickChart size={16} /><span>{mobile ? '永续' : '永续交易'}</span>
          </a>
          {live && (eventsAvailable || cashAvailable || eventPage) && <a href="/events" onClick={followPageLink} aria-label="事件合约" aria-current={eventPage ? 'page' : undefined}>
            <Timer size={16} /><span>{mobile ? '事件' : '事件合约'}</span>
          </a>}
          <a href="/predictions" onClick={followPageLink} aria-label="预测市场" aria-current={predictionPage ? 'page' : undefined}>
            <ChartNoAxesCombined size={16} /><span>{mobile ? '预测' : '预测市场'}</span>
          </a>
          <a href="/account" onClick={followPageLink} aria-label="个人中心" aria-current={accountPage ? 'page' : undefined}>
            <CircleUserRound size={16} /><span>{mobile ? '我的' : '个人中心'}</span>
          </a>
        </nav>
        <div className="wallet-wrap">
          {live && !loading && <Suspense fallback={null}>
            <NoticeCenter key={desk.address ?? 'guest'} mode={mode} owner={desk.address}
              getProvider={desk.getFundingProvider} onConnect={openWallet} />
          </Suspense>}
          <span className="market-mode" data-mode={loading ? 'loading' : mode}>
            {loading ? <SproutIndicator size={16} /> : <i />}<span>{loading ? '连接中' : !markets.length ? '行情未就绪' : live
              ? networkLabel : '模拟模式'}</span>
          </span>
          {connected ? <Dropdown trigger={['click']} placement="bottomRight" autoFocus open={walletMenu} onOpenChange={setWalletMenu} classNames={{ root: 'terminal-menu' }}
            menu={{ 'aria-label': '钱包操作', items: [
              { key: 'account', label: <a href="/account" onClick={followPageLink}>个人中心</a> },
              { key: 'disconnect', label: '断开连接', onClick: disconnectWallet },
            ] }}>
            {walletButton}
          </Dropdown> : walletButton}
        </div>
      </div>
    </Layout.Header>
    {tradingConfig?.announcement && <aside className="trade-announcement" aria-label="交易页提示">{tradingConfig.announcement}</aside>}

    {live && walletDialog && <Suspense fallback={<span className="sr-only" role="status">正在加载钱包列表</span>}>
      <WalletDialog mode={mode} open={walletDialog === 'open'} pending={desk.busy ? walletAttempt : undefined}
        error={walletAttempt && !desk.busy && desk.notice?.kind === 'error' ? desk.notice.text : undefined}
        onClose={() => { setWalletDialog('closed'); if (!desk.address) setFundingView(undefined); }} onConnect={chooseWallet} />
    </Suspense>}
    {live && desk.address && fundingView && <Suspense fallback={<span className="sr-only" role="status">正在加载充提</span>}>
      <FundingDialog key={mode + ':' + desk.address + ':' + fundingView} mode={mode} owner={desk.address}
        getProvider={desk.getFundingProvider} view={fundingView} availability={tradingConfig?.funding}
        onClose={() => setFundingView(undefined)} onHistory={() => setFundingView('history')}
        onRefreshAvailability={() => setFundingRefresh(value => value + 1)} onBalanceChange={desk.refreshWalletBalances} />
    </Suspense>}

    {predictionPage ? <Suspense fallback={<main className="sprout-page-loading" role="status">
      <SproutIndicator size={82} /><span>正在加载预测市场</span>
    </main>}>
      <Predictions key={mode + ':' + (desk.address ?? 'guest')} desk={desk} search={search} followPageLink={followPageLink} onConnect={openWallet}
        tradingEnabled={mode === 'mainnet' && catalog.confirmed}
        onDeposit={() => openFunding('deposit')} />
    </Suspense> : eventPage ? <Suspense fallback={<main className="sprout-page-loading" role="status">
      <SproutIndicator size={82} /><span>正在加载事件合约</span>
    </main>}>
      {live && !loading
        ? <EventContracts mobile={mobile} key={(desk.address ?? 'guest') + ':' + mode + ':' + activeEventNamespace}
          namespace={activeEventNamespace} switchNamespace={cashAvailable && eventsAvailable !== false ? setEventNamespace : undefined}
          mode={mode} owner={desk.address} getProvider={desk.getFundingProvider} onConnect={openWallet} />
        : <main className="sprout-page-loading"><span>{loading ? '正在连接交易服务' : '事件合约暂不可用'}</span></main>}
    </Suspense> : accountPage ? <Suspense fallback={<main className="sprout-page-loading" role="status">
      <SproutIndicator size={82} /><span>正在加载个人中心</span>
    </main>}>
      <AccountCenter mobile={mobile} mode={mode} desk={desk} markets={markets} eventsAvailable={eventsAvailable === true}
        onConnect={openWallet} canConnect={canConnect} onFunding={openFunding} followPageLink={followPageLink} />
    </Suspense> : mobile ? <MobileTrade view={mobileView} onSelect={selectMobileView} picker={picker}
      chart={chart} book={book} order={ticket} portfolio={portfolio} feed={feed} symbol={current} />
    : <Layout.Content id="trade" className="terminal">
      <MarketStrip feed={feed} symbol={current} quote={quote} motion={motion} picker={picker} />
      <Workspace chart={chart} book={book} portfolio={portfolio}
        order={<aside className="order-rail" aria-label="下单与账户权益">
          {ticket}
          <AccountEquity key={desk.address ?? 'guest'} desk={desk} mode={mode} quote={quote} dex={market?.dex}
            markets={markets} onConnect={openWallet} onFunding={openFunding} />
        </aside>} />

      <Layout.Footer className="statusbar">
        <MarketStatus feed={feed} symbol={current} />
        <span>{live ? networkLabel : '本地模拟交易'}</span>
        {live && desk.latency.samples > 0 && <span>订单回执 P50 {numberText(desk.latency.p50, 0)} ms · P95 {numberText(desk.latency.p95, 0)} ms</span>}
      </Layout.Footer>
    </Layout.Content>}
  </Layout>;
}

function MarketStatus({ feed, symbol }: { feed: MarketFeed; symbol?: SymbolName }) {
  const stale = useMarketSlice(feed, symbol, value => value.stale);
  return <span><i className={stale ? 'stale-dot' : 'live-dot'} />{stale ? '等待行情' : '行情已连接'}</span>;
}
