import { lazy, Suspense, useState } from 'react';
import { Button, Tabs } from 'antd';
import { Wallet } from 'lucide-react';
import { AccountActivityEmpty } from './account-activity-empty';
import type { TradeDesk } from './desk';
import { EmptyState } from './empty-state';
import type { Market, Mode, Position, SymbolName } from './types';
import { WorkspaceGrip } from './workspace';
import type { PositionView } from './perpetual-positions';

const AccountTable = lazy(() => import('./account-table'));
const accountTabs = [
  { key: 'positions', label: '持仓' },
  { key: 'orders', label: '当前委托' },
  { key: 'fills', label: '成交历史' },
] as const;
const positionViews = [{ key: 'details', label: '明细' }, { key: 'table', label: '表格' }] as const;
const positionViewKey = 'sprout.perpetual-positions.view';

function readPositionView(): PositionView {
  try { if (localStorage.getItem(positionViewKey) === 'table') return 'table'; } catch { /* Storage can be disabled. */ }
  return 'details';
}

export function Portfolio({ desk, mode, markets, onClose, onConnect, canConnect, mobile, currentSymbol }: {
  desk: TradeDesk; mode: Mode; markets: Market[]; onClose: (position: Position) => void; onConnect: () => void; canConnect: boolean; mobile?: boolean; currentSymbol?: SymbolName;
}) {
  const [tab, setTab] = useState('positions');
  const [positionView, setPositionView] = useState(readPositionView);
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const activeTab = mobile && tab === 'fills' ? 'positions' : tab;
  const showPositionControls = !mobile && activeTab === 'positions' && desk.account.positions.length > 0;

  function selectView(view: PositionView) {
    setPositionView(view);
    try { localStorage.setItem(positionViewKey, view); } catch { /* Keep the current view in memory. */ }
  }

  const connected = mode === 'demo' ? desk.demoActive : Boolean(desk.address);
  const enabled = mode === 'demo' || desk.authorized;
  const syncing = mode !== 'demo' && connected && !desk.accountFresh;
  const connectLabel = mode === 'demo' ? '启动模拟交易' : '连接钱包';

  function content(key: (typeof accountTabs)[number]['key'], label: string) {
    if (desk.account[key].length) return <Suspense fallback={<EmptyState title="正在加载账户明细" loading />}>
      <AccountTable tab={key} desk={desk} markets={markets} enabled={enabled} onClose={onClose} mobile={mobile}
        positionView={positionView} positionSymbol={onlyCurrent && !mobile ? currentSymbol : undefined} />
    </Suspense>;
    if (!connected) return <EmptyState icon={Wallet} title={connectLabel + '后查看' + label}
      action={<Button onClick={onConnect} disabled={!canConnect}>{connectLabel}</Button>} />;
    return syncing ? <EmptyState title="正在同步账户" loading /> : <AccountActivityEmpty tab={key} />;
  }

  const tabs = mobile ? accountTabs.filter(({ key }) => key !== 'fills') : accountTabs;

  return <section id="portfolio" className={mobile ? 'phone-portfolio' : 'panel history-panel'} aria-label="持仓与订单">
    <Tabs destroyOnHidden activeKey={activeTab} onChange={setTab} tabBarGutter={mobile ? 16 : 17}
      className={mobile ? 'phone-portfolio-tabs' : 'view-tabs portfolio-tabs'}
      classNames={mobile ? undefined : { header: 'workspace-drag-handle' }}
      tabBarExtraContent={{
        left: mobile ? undefined : <WorkspaceGrip label="持仓" />,
        right: (showPositionControls || syncing) ? <div className="portfolio-controls">
          {syncing && <span className="sync-tag">同步中</span>}
          {showPositionControls && <>
            {currentSymbol && <label className="portfolio-filter">
              <input type="checkbox" checked={onlyCurrent} onChange={event => setOnlyCurrent(event.target.checked)} />
              只看当前合约
            </label>}
            <div className="position-view-switch" role="group" aria-label="持仓显示方式">
              {positionViews.map(({ key, label }) => <button key={key} type="button" aria-pressed={positionView === key}
                onClick={() => selectView(key)}>{label}</button>)}
            </div>
          </>}
        </div> : undefined,
      }}
      items={tabs.map(({ key, label }) => {
        const count = desk.account[key].length;
        const visibleCount = connected && (!syncing || count > 0);
        return {
          key,
          label: mobile ? <span className="phone-portfolio-tab">
            {label} <span>{visibleCount ? count : '—'}</span>
          </span> : <span className="portfolio-tab">{label}{visibleCount && key !== 'fills' &&
            <> <span className="portfolio-tab-count">{count}</span></>}</span>,
          children: content(key, label),
        };
      })} />
  </section>;
}

