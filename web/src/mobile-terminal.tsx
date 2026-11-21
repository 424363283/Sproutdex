import { useSyncExternalStore } from 'react';
import { CandlestickChart, Layers, ListOrdered, SlidersHorizontal } from 'lucide-react';

const mobileQuery = '(max-width: 767px), (max-width: 950px) and (max-height: 500px) and (pointer: coarse)';

function subscribeToMobileLayout(onChange: () => void) {
  const media = window.matchMedia(mobileQuery);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function useMobileTerminal() {
  return useSyncExternalStore(subscribeToMobileLayout, () => window.matchMedia(mobileQuery).matches, () => false);
}

export function revealTradingSection(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: 'start' });
}

export function TradingShortcuts({ chart, book, order, portfolio }: {
  chart: string; book?: string; order: string; portfolio: string;
}) {
  const sections = [
    { id: chart, label: '图表', Icon: CandlestickChart },
    { id: book, label: '盘口', Icon: ListOrdered },
    { id: portfolio, label: '持仓', Icon: Layers },
    { id: order, label: '下单', Icon: SlidersHorizontal },
  ];
  return <div className="trading-shortcuts" role="group" aria-label="交易页快捷操作">
    {sections.map(({ id, label, Icon }) => id && <button type="button" key={id} aria-controls={id}
      className={id === order ? 'shortcut-order' : undefined} onClick={() => revealTradingSection(id)}>
      <Icon size={16} aria-hidden /><span>{label}</span>
    </button>)}
  </div>;
}
