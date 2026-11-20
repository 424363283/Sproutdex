import { Button, Table, type TableColumnsType } from 'antd';
import { AccountActivityEmpty, type AccountActivityTab } from './account-activity-empty';
import type { TradeDesk } from './desk';
import { marketQuote, numberText, priceText, timeText } from './market';
import type { Fill, Market, OpenOrder, Position } from './types';

const tableProps = { size: 'small', pagination: false, className: 'trade-table', scroll: { x: 'max-content' } } as const;
const positionColumns: TableColumnsType<Position> = [
  { title: '合约', dataIndex: 'coin' },
  { title: '方向', key: 'side', render: (_, position) => Number(position.szi) > 0 ? <span className="positive">多</span> : <span className="negative">空</span> },
  { title: '数量', key: 'size', className: 'trade-number', render: (_, position) => position.szi.replace(/^-/, '') },
  { title: '开仓价', key: 'entry', className: 'trade-number', render: (_, position) => priceText(position.entryPx ?? undefined) },
];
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
};

export default function AccountTable({ tab, desk, markets, enabled, onClose, readOnly }: Props) {
  const locale = { emptyText: <AccountActivityEmpty tab={tab} table /> };
  if (tab === 'positions') {
    return <Table<Position> {...tableProps} locale={locale} rowKey="coin" dataSource={desk.account.positions} columns={[
      ...positionColumns,
      { title: '未实现盈亏', key: 'pnl', className: 'trade-number', render: (_, position) => {
        const market = markets.find(item => item.symbol === position.coin);
        return numberText(position.unrealizedPnl) + (market ? ' ' + marketQuote(market) : '');
      } },
      ...(!readOnly ? [{ title: '操作', key: 'action', render: (_: unknown, position: Position) =>
        <Button className="trade-action" disabled={!enabled || !desk.accountFresh || !markets.some(market => market.symbol === position.coin)}
          onClick={() => onClose?.(position)}>平仓</Button>,
      }] : []),
    ]} />;
  }

  if (tab === 'orders') {
    return <Table<OpenOrder> {...tableProps} locale={locale} rowKey={order => order.coin + '/' + order.oid} dataSource={desk.account.orders} columns={[
      ...orderColumns,
      ...(!readOnly ? [{ title: '操作', key: 'action', render: (_: unknown, order: OpenOrder) => {
        const market = markets.find(item => item.symbol === order.coin);
        return <Button className="trade-action" disabled={!enabled || desk.busy || !market || desk.pending.some(item => item.id === order.oid)}
          onClick={() => { if (market) desk.cancel(order, market); }}>撤单</Button>;
      } }] : []),
    ]} />;
  }

  return <Table<Fill> {...tableProps} locale={locale} dataSource={desk.account.fills} columns={fillColumns}
    rowKey={fill => [fill.coin, fill.time, fill.tid, fill.oid].join('/')} />;
}
