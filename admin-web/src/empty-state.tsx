import { Layers3, type LucideIcon } from 'lucide-react';

export function OpsEmptyState({ title, description, icon: Icon = Layers3, compact }: {
  title: string; description?: string; icon?: LucideIcon; compact?: boolean;
}) {
  return <div className="ops-empty-state" data-compact={compact || undefined} role="status">
    <span className="ops-empty-icon" aria-hidden="true"><Icon size={22} strokeWidth={1.65} /></span>
    <div className="ops-empty-copy">
      <strong>{title}</strong>
      {description && <p>{description}</p>}
    </div>
  </div>;
}
