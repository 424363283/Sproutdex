import { Layers3, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { SproutIndicator } from './sprout-loading';
import './empty-state.css';

type Props = {
  title: string;
  description?: string;
  icon?: LucideIcon;
  action?: ReactNode;
  variant?: 'panel' | 'compact' | 'chart' | 'table';
  loading?: boolean;
  className?: string;
};

export function EmptyState({ title, description, icon: Icon = Layers3, action, variant = 'panel', loading, className }: Props) {
  return <div className={className ? 'empty-state ' + className : 'empty-state'} data-variant={variant}>
    <span className="empty-state-icon" aria-hidden="true">
      {loading ? <SproutIndicator size={variant === 'compact' ? 31 : 42} /> : <Icon size={22} strokeWidth={1.65} />}
    </span>
    <div className="empty-state-copy" role="status">
      <strong>{title}</strong>
      {description && <p>{description}</p>}
    </div>
    {action && <div className="empty-state-action">{action}</div>}
  </div>;
}
