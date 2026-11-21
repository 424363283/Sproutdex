import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';

const mobileQuery = '(max-width: 767px), (max-width: 950px) and (max-height: 500px) and (pointer: coarse)';

function subscribeToMobileLayout(onChange: () => void) {
  const media = window.matchMedia(mobileQuery);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function useMobileTerminal() {
  return useSyncExternalStore(subscribeToMobileLayout, () => window.matchMedia(mobileQuery).matches, () => false);
}

export function useMobileKeyboard(mobile: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!mobile || !viewport) return;
    const update = () => setOpen(viewport.scale === 1 && window.innerHeight - viewport.height > 100);
    update();
    viewport.addEventListener('resize', update);
    return () => viewport.removeEventListener('resize', update);
  }, [mobile]);
  return mobile && open;
}

export function revealTradingSection(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: 'start' });
}

export function MobileViewTabs<T extends string>({ label, views, active, onSelect }: {
  label: string; views: readonly { value: T; label: string; controls: string }[];
  active: T; onSelect: (view: T) => void;
}) {
  return <div className="phone-view-tabs" role="group" aria-label={label}>
    {views.map(view => <button type="button" key={view.value} aria-controls={view.controls} aria-pressed={view.value === active}
      onClick={() => onSelect(view.value)}>{view.label}</button>)}
  </div>;
}

export function MobileBackBar({ title, onBack }: { title: string; onBack: () => void }) {
  return <header className="phone-back-bar">
    <button type="button" aria-label="返回" onClick={onBack}><ChevronLeft size={20} aria-hidden /></button>
    <h1>{title}</h1>
  </header>;
}

export function MobileRecord({ title, status, fields, action }: {
  title: ReactNode; status?: ReactNode; fields: [string, ReactNode][]; action?: ReactNode;
}) {
  return <article className="phone-record">
    <header><strong>{title}</strong>{status}</header>
    <dl>{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {action && <footer>{action}</footer>}
  </article>;
}
