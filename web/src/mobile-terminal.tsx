import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  const mobile = useMobileTerminal();
  const toolbar = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(chart);

  useEffect(() => {
    const bar = toolbar.current;
    if (!mobile || !bar) return;
    const sections = [book, order, portfolio, chart]
      .flatMap(id => {
        const section = id && document.getElementById(id);
        return section ? [section] : [];
      });
    let frame = 0;
    const sync = () => {
      frame = 0;
      const cutoff = bar.getBoundingClientRect().bottom + 12;
      const root = document.documentElement;
      const atBottom = root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
      const current = atBottom ? sections[0] : sections.find(section => section.getBoundingClientRect().top <= cutoff);
      setActive(current?.id ?? chart);
    };
    function scheduleSync() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    scheduleSync();
    window.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
    };
  }, [mobile, chart, portfolio, order, book]);

  if (!mobile) return null;

  const sections = [
    { id: chart, label: '图表', Icon: CandlestickChart },
    { id: portfolio, label: '持仓', Icon: Layers },
    { id: order, label: '下单', Icon: SlidersHorizontal },
    { id: book, label: '盘口', Icon: ListOrdered },
  ];
  return <div ref={toolbar} className="trading-shortcuts" role="group" aria-label="交易页快捷操作">
    {sections.map(({ id, label, Icon }) => id && <button type="button" key={id} aria-controls={id}
      aria-current={active === id ? 'location' : undefined} onClick={() => {
        setActive(id);
        revealTradingSection(id);
      }}>
      <Icon size={14} aria-hidden /><span>{label}</span>
    </button>)}
  </div>;
}
