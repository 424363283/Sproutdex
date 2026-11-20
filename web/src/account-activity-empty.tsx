import { BriefcaseBusiness, History, ListTodo } from 'lucide-react';
import { EmptyState } from './empty-state';

const activity = {
  positions: { icon: BriefcaseBusiness, title: '暂无持仓', description: '开仓后，持仓信息会显示在这里。' },
  orders: { icon: ListTodo, title: '暂无委托', description: '尚未成交的委托会显示在这里。' },
  fills: { icon: History, title: '暂无成交记录', description: '订单成交后，可在这里查看价格和费用。' },
};
export type AccountActivityTab = keyof typeof activity;

export function AccountActivityEmpty({ tab, table }: { tab: AccountActivityTab; table?: boolean }) {
  return <EmptyState {...activity[tab]} variant={table ? 'table' : 'panel'} />;
}
