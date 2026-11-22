import { useEffect, useState, type MouseEventHandler, type ReactNode } from 'react';
import { Alert, Button, Input, Modal, Select, Tabs } from 'antd';
import { Wallet } from 'lucide-react';
import { userOutcome } from '@nktkas/hyperliquid/api/exchange';
import type { SpotClearinghouseStateResponse } from '@nktkas/hyperliquid/api/info';
import { assetText, useAccountInfo } from './account-center-data';
import type { TradeDesk } from './desk';
import { definiteFailure } from './hyperliquid';
import { readPredictionFills, readPredictionHistory, readPredictionOrders, usePredictionSettlement } from './prediction-feed';
import { parsePredictionCoin, predictionAmount, predictionAsset, predictionKey, predictionLink, predictionPayout, predictionTime, toPredictionMarket, type PredictionMarket } from './prediction-market';
import { conversionLabels, predictionConversion, preparePredictionConversion, type ConversionKind } from './prediction-trading';
import { ACTION_WINDOW_MS, type Address } from './types';

const activityLabels = { positions: '持仓', open: '当前委托', fills: '成交', history: '历史委托', settlements: '结算' } as const;
type ActivityTab = keyof typeof activityLabels;

function statusLabel(status: string) {
  if (status === 'outcomeSettledCanceled') return '到期撤销';
  if (status === 'filled') return '已成交';
  if (status === 'open') return '挂单中';
  if (/cancel/i.test(status)) return '已撤销';
  if (/reject/i.test(status)) return '已拒绝';
  return status;
}

export function PredictionActivity({ desk, markets, onConnect, followPageLink }: {
  desk: TradeDesk; markets: Map<number, PredictionMarket>; onConnect: () => void; followPageLink: MouseEventHandler<HTMLElement>;
}) {
  const [tab, setTab] = useState<ActivityTab>('positions');
  const [limit, setLimit] = useState(15);
  const [revision, setRevision] = useState(0);
  const balances = desk.spot.data?.balances;
  const owner = desk.address;
  const orders = useAccountInfo('mainnet', tab === 'open' ? owner : undefined, readPredictionOrders, 10_000, revision);
  const history = useAccountInfo('mainnet', tab === 'history' || tab === 'settlements' ? owner : undefined, readPredictionHistory, 30_000, revision);
  const fills = useAccountInfo('mainnet', tab === 'fills' || tab === 'settlements' ? owner : undefined, readPredictionFills, 30_000, revision);

  useEffect(() => {
    if (!desk.busy) setRevision(value => value + 1);
  }, [desk.busy, desk.pending]);

  function positionLink(coin: string) {
    const decoded = parsePredictionCoin(coin);
    if (!decoded) return coin;
    const market = markets.get(decoded.id);
    return <a href={predictionLink(decoded.id, decoded.side)} onClick={followPageLink}>
      {market ? market.title + ' · ' + market.sides[decoded.side] : '结果 #' + decoded.id + ' · ' + (decoded.side === 0 ? '是' : '否')}
    </a>;
  }

  function body() {
    if (tab === 'positions') {
      if (!balances) return <ActivityState loading={desk.spot.loading} />;
      const positions = balances.filter(balance => parsePredictionCoin(balance.coin) && Number(balance.total) > 0);
      return <ActivityTable headers={['市场', '持有份额', '委托占用', '持仓成本']} limit={limit} onMore={() => setLimit(value => value + 15)}
        rows={positions.map(balance => ({ key: balance.coin, cells: [
          positionLink(balance.coin), assetText(balance.total), assetText(balance.hold), assetText(balance.entryNtl),
        ] }))} />;
    }
    if (tab === 'open') {
      if (!orders.data) return <ActivityState loading={orders.loading} />;
      return <ActivityTable headers={['市场', '方向', '限价', '剩余份额', '操作']} limit={limit} onMore={() => setLimit(value => value + 15)}
        rows={orders.data.map(order => {
          const decoded = parsePredictionCoin(order.coin)!;
          const pending = desk.pending.find(item => item.type === 'cancel' && item.id === order.oid);
          return { key: order.coin + '/' + order.oid, cells: [
            positionLink(order.coin), order.side === 'B' ? '买入' : '卖出', assetText(order.limitPx), assetText(order.sz),
            <Button disabled={desk.busy || orders.failed || Boolean(pending && !pending.missing)} onClick={() => {
              if (pending?.missing) desk.clearMissing(pending.id);
              else if (desk.authorized) {
                const asset = predictionAsset(decoded.id, decoded.side);
                desk.cancel(order, { assetId: asset.assetId, symbol: asset.coin }, owner);
              } else desk.authorize();
            }}>{pending ? pending.missing ? '已核对' : '核对撤单中' : desk.authorized ? '撤单' : '授权交易'}</Button>,
          ] };
        })} />;
    }
    if (tab === 'fills') {
      if (!fills.data) return <ActivityState loading={fills.loading} />;
      return <ActivityTable headers={['市场', '方向', '成交价', '成交份额', '手续费', '其中服务费', '时间']} limit={limit} onMore={() => setLimit(value => value + 15)}
        rows={fills.data.map(fill => ({ key: fill.coin + '/' + fill.tid, cells: [
          positionLink(fill.coin), fill.side === 'B' ? '买入' : '卖出', assetText(fill.px), assetText(fill.sz),
          assetText(fill.fee) + ' ' + fill.feeToken,
          fill.builderFee === undefined ? '—' : assetText(fill.builderFee) + ' ' + fill.feeToken, predictionTime(fill.time),
        ] }))} />;
    }
    if (tab === 'history') {
      if (!history.data) return <ActivityState loading={history.loading} />;
      return <ActivityTable headers={['市场', '方向', '价格', '委托份额', '状态', '时间']} limit={limit} onMore={() => setLimit(value => value + 15)}
        rows={history.data.map(({ order, status, statusTimestamp }) => ({
          key: order.coin + '/' + order.oid + '/' + statusTimestamp, cells: [
            positionLink(order.coin), order.side === 'B' ? '买入' : '卖出', assetText(order.limitPx), assetText(order.origSz),
            statusLabel(status), predictionTime(statusTimestamp),
          ],
        }))} />;
    }
    const credits = new Map<number, SpotClearinghouseStateResponse['balances'][number]>();
    for (const balance of balances ?? []) {
      const id = predictionKey(/^o(\d+)$/.exec(balance.coin)?.[1]);
      if (id !== undefined) credits.set(id, balance);
    }
    const related = [...(fills.data ?? []).map(fill => fill.coin),
      ...(history.data ?? []).map(item => item.order.coin)].flatMap(coin => {
      const decoded = parsePredictionCoin(coin);
      return decoded && !markets.has(decoded.id) ? [decoded.id] : [];
    });
    const ids = [...new Set([...credits.keys(), ...related])];
    if (!ids.length) return <ActivityState loading={desk.spot.loading || history.loading || fills.loading}
      empty={history.failed || fills.failed || desk.spot.failed ? undefined : '暂无相关结算记录'} />;
    return <ActivityTable headers={['市场', '兑付结果（每份）', '链上余额记录']} limit={limit} onMore={() => setLimit(value => value + 10)}
      rows={ids.map(id => ({ key: id, cells: [
        <a href={predictionLink(id)} onClick={followPageLink}>结果 #{id}</a>,
        <SettlementRate id={id} />,
        credits.has(id) ? assetText(credits.get(id)?.total) : '—',
      ] }))} />;
  }

  return <section className="prediction-panel prediction-activity">
    <header><h2><Wallet size={17} />我的预测</h2>{owner && <Button onClick={() => { setRevision(value => value + 1); desk.refreshWalletBalances(); }}>刷新</Button>}</header>
    {!owner ? <div className="prediction-empty prediction-activity-empty">
      <Wallet size={24} aria-hidden="true" /><p>连接钱包后查看持仓、委托与结算。</p><Button onClick={onConnect}>连接钱包</Button>
    </div> :
      <>
        <Tabs activeKey={tab} items={Object.entries(activityLabels).map(([key, label]) => ({ key, label }))}
          onChange={key => { setTab(key as ActivityTab); setLimit(key === 'settlements' ? 6 : 15); }} />
        {tab === 'open' && desk.notice && <Alert type={desk.notice.kind} title={desk.notice.text} />}
        {body()}
      </>}
  </section>;
}

function SettlementRate({ id }: { id: number }) {
  const result = usePredictionSettlement(id);
  const detail = result?.data;
  const payout = detail && predictionPayout(detail);
  if (!detail || !payout) return result?.data === null ? <>等待结算</> : <>—</>;
  const market = toPredictionMarket(detail.spec, [], undefined, detail.question?.description);
  return <>{payout.map((value, index) => <span key={index}>
    {market.sides[index]} {value} {market.quote}{index === 0 ? ' / ' : ''}
  </span>)}</>;
}

function ActivityState({ loading, empty }: { loading?: boolean; empty?: string }) {
  return <div className="prediction-empty prediction-secondary" role="status">
    {loading ? '正在同步账户…' : empty ?? '读取暂不可用，请刷新。'}
  </div>;
}

function ActivityTable({ headers, rows, limit, onMore }: {
  headers: string[]; rows: { key: string | number; cells: ReactNode[] }[]; limit: number; onMore: () => void;
}) {
  return rows.length ? <>
    <div className="prediction-table-scroll"><table><thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead>
      <tbody>{rows.slice(0, limit).map(row => <tr key={row.key}>{row.cells.map((cell, index) => <td key={index}>{cell}</td>)}</tr>)}</tbody>
    </table></div>
    {rows.length > limit && <div className="prediction-more"><Button onClick={onMore}>加载更多</Button></div>}
  </> : <ActivityState empty="暂无记录" />;
}

const conversionKey = (owner: Address) => 'sprout:mainnet:outcome-conversion:' + owner;

function readConversion(owner: Address) {
  try { return Math.max(0, Number(sessionStorage.getItem(conversionKey(owner))) || 0); } catch { return 0; }
}

export function PredictionConversions({ market, owner, desk }: { market: PredictionMarket; owner: Address; desk: TradeDesk }) {
  const [kind, setKind] = useState<ConversionKind>('splitOutcome');
  const [amount, setAmount] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const [deadline, setDeadline] = useState(() => readConversion(owner));
  const [now, setNow] = useState(Date.now);
  const spot = desk.spot.failed ? undefined : desk.spot.data;
  const preview = predictionConversion(kind, market, amount, spot, desk.accountMode);
  const quantity = predictionAmount(amount);
  const ready = quantity && preview?.maximum !== undefined && quantity.lte(preview.maximum);

  useEffect(() => {
    if (!deadline || deadline <= Date.now()) return;
    const timer = setTimeout(() => setNow(Date.now()), deadline - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [deadline]);

  function remember(until: number) {
    setDeadline(until);
    setNow(Date.now());
    try {
      if (until) sessionStorage.setItem(conversionKey(owner), String(until));
      else sessionStorage.removeItem(conversionKey(owner));
    } catch { /* Local state still tracks the current action. */ }
  }

  async function convert() {
    if (!ready || deadline) return;
    setConfirm(false);
    setNotice('');
    await desk.runPrediction(owner, async (session, assertCurrent) => {
      const action = await preparePredictionConversion(owner, market, kind, amount);
      assertCurrent();
      const expiresAfter = Date.now() + ACTION_WINDOW_MS;
      remember(expiresAfter + 5000);
      try {
        await userOutcome(session, action, { expiresAfter });
        remember(0);
        setAmount('');
        setNotice('链上已确认份额转换。');
      } catch (error) {
        if (definiteFailure(error)) {
          remember(0);
          throw error;
        }
      } finally {
        desk.refreshWalletBalances();
      }
    });
  }

  const actions = Object.entries(conversionLabels).filter(([value]) => market.question && market.question.settledNamedOutcomes.length === 0 ||
    value === 'splitOutcome' || value === 'mergeOutcome').map(([value, label]) => ({ value, label }));
  return <details className="prediction-panel prediction-conversions">
    <summary>份额转换</summary>
    <label>操作<Select aria-label="转换方式" value={kind} options={actions} onChange={setKind} /></label>
    <label>数量<Input aria-label="转换数量" value={amount} maxLength={18} inputMode="decimal" onChange={event => setAmount(event.target.value)} /></label>
    {preview && <dl className="prediction-estimate">
      <div><dt>消耗</dt><dd>{preview.from}</dd></div>
      <div><dt>获得</dt><dd>{preview.to}</dd></div>
      <div><dt>可转换</dt><dd>{assetText(preview.maximum)}</dd></div>
    </dl>}
    {notice && <Alert type="success" title={notice} />}
    {deadline > 0 && <Alert type="warning" title="转换回执待确认" description="请刷新并核对现货余额与份额变动。"
      action={now >= deadline ? <Button onClick={() => remember(0)}>已核对</Button> : undefined} />}
    {desk.authorized ? <Button disabled={!ready || deadline > 0 || desk.busy} onClick={() => setConfirm(true)}>查看并确认</Button> :
      <Button loading={desk.busy} onClick={desk.authorize}>授权主网交易</Button>}
    <Modal open={confirm} onCancel={() => setConfirm(false)} onOk={() => void convert()}
      title={conversionLabels[kind]} centered okText="确认提交" cancelText="返回" okButtonProps={{ disabled: !ready || desk.busy }}>
      <p>转换数量 {quantity?.toFixed()}</p>
      <p>消耗 {preview?.from}</p>
      <p>获得 {preview?.to}</p>
    </Modal>
  </details>;
}
