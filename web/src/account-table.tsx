import { Button, Table, type TableColumnsType } from 'antd';
import { AccountActivityEmpty, type AccountActivityTab } from './account-activity-empty';
import type { TradeDesk } from './desk';
import { MobileRecord } from './mobile-terminal';
import { priceText, timeText } from './market';
import { PerpetualPositions, type PositionView } from './perpetual-positions';
import type { Fill, Market, OpenOrder, Position, SymbolName } from './types';

const tableProps = { size: 'small', pagination: false, className: 'trade-table', scroll: { x: 'max-content' } } as const;
const orderColumns: TableColumnsType<OpenOrder> = [
  { title: '合约', dataIndex: 'coin' },
  { title: '方向', key: 'side', render: (_, order) => tradeSide(order.side) },
  { title: '剩余数量', dataIndex: 'sz', className: 'trade-number' },
  { title: '限价', key: 'price', className: 'trade-number', render: (_, order) => priceText(order.limitPx) },
  { title: '时间', key: 'time', className: 'trade-number', render: (_, order) => timeText(order.timestamp) },
];
const fillColumns: TableColumnsType<Fill> = [
  { title: '合约', dataIndex: 'coin' },
  { title: '方向', key: 'side', render: (_, fill) => tradeSide(fill.side) },
  { title: '数量', dataIndex: 'sz', className: 'trade-number' },
  { title: '成交价', key: 'price', className: 'trade-number', render: (_, fill) => priceText(fill.px) },
  { title: '总费用', key: 'fee', className: 'trade-number', render: (_, fill) => `${fill.fee} ${fill.feeToken}` },
  { title: '其中服务费', key: 'builderFee', className: 'trade-number',
    render: (_, fill) => fill.builderFee === undefined ? '—' : `${fill.builderFee} ${fill.feeToken}` },
  { title: '时间', key: 'time', className: 'trade-number', render: (_, fill) => timeText(fill.time) },
];

function tradeSide(side: OpenOrder['side']) {
  return side === 'B' ? <span className="positive">买入</span> : <span className="negative">卖出</span>;
}

type Props = {
  tab: AccountActivityTab;
  desk: TradeDesk;
  markets: Market[];
  enabled?: boolean;
  onClose?: (position: Position) => void;
  readOnly?: boolean;
  mobile?: boolean;
  positionSymbol?: SymbolName;
  positionView?: PositionView;
};

export default function AccountTable({ tab, desk, markets, enabled, onClose, readOnly, mobile, positionSymbol, positionView }: Props) {
  const locale = { emptyText: <AccountActivityEmpty tab={tab} table /> };
  function cancelButton(order: OpenOrder) {
    const market = markets.find(item => item.symbol === order.coin);
    return <Button className="trade-action" disabled={!enabled || desk.busy || !market || desk.pending.some(item => item.id === order.oid)}
      onClick={() => { if (market) desk.cancel(order, market); }}>撤单</Button>;
  }

  if (tab === 'positions') {
    if (!desk.account.positions.length) return <AccountActivityEmpty tab={tab} table={!mobile} />;
    return <PerpetualPositions positions={desk.account.positions} markets={markets} mobile={mobile} filterSymbol={positionSymbol} view={positionView}
      onClose={readOnly ? undefined : onClose} canClose={Boolean(enabled && desk.accountFresh)} />;
  }

  if (mobile) {
    if (!desk.account[tab].length) return <AccountActivityEmpty tab={tab} />;
    if (tab === 'orders') return <div className="phone-records">{desk.account.orders.map(order =>
      <MobileRecord key={order.coin + '/' + order.oid} title={order.coin} status={tradeSide(order.side)}
        fields={[[ '剩余数量', order.sz ], [ '限价', priceText(order.limitPx) ], [ '时间', timeText(order.timestamp) ]]}
        action={!readOnly && cancelButton(order)} />)}</div>;
    return <div className="phone-records">{desk.account.fills.map(fill =>
      <MobileRecord key={[fill.coin, fill.time, fill.tid, fill.oid].join('/')} title={fill.coin} status={tradeSide(fill.side)}
        fields={[[ '数量', fill.sz ], [ '成交价', priceText(fill.px) ], [ '总费用', fill.fee + ' ' + fill.feeToken ],
          [ '其中服务费', fill.builderFee === undefined ? '—' : fill.builderFee + ' ' + fill.feeToken ], [ '时间', timeText(fill.time) ]]} />)}</div>;
  }
  if (tab === 'orders') {
    return <Table<OpenOrder> {...tableProps} locale={locale} rowKey={order => order.coin + '/' + order.oid} dataSource={desk.account.orders} columns={[
      ...orderColumns,
      ...(!readOnly ? [{ title: '操作', key: 'action', render: (_: unknown, order: OpenOrder) => cancelButton(order) }] : []),
    ]} />;
  }

  return <Table<Fill> {...tableProps} locale={locale} dataSource={desk.account.fills} columns={fillColumns}
    rowKey={fill => [fill.coin, fill.time, fill.tid, fill.oid].join('/')} />;
}
