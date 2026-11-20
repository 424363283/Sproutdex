import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import { numberText } from './market';
import { NumberTicker } from './vendor/dissolve/number-ticker';
import type { SymbolName } from './types';

const reducedMotion = '(prefers-reduced-motion: reduce)';

function subscribeToMotion(callback: () => void) {
  if (typeof matchMedia !== 'function') return () => {};
  const media = matchMedia(reducedMotion);
  media.addEventListener('change', callback);
  document.addEventListener('visibilitychange', callback);
  return () => {
    media.removeEventListener('change', callback);
    document.removeEventListener('visibilitychange', callback);
  };
}

export function useMotion() {
  return useSyncExternalStore(
    subscribeToMotion,
    () => !document.hidden && typeof matchMedia === 'function' && !matchMedia(reducedMotion).matches,
    () => false,
  );
}

export const QuoteFlash = memo(function QuoteFlash({ symbol, price, motion }: { symbol?: SymbolName; price?: string; motion: boolean }) {
  const marker = useRef<HTMLElement>(null);
  const last = useRef({ symbol, price });
  const flash = useRef<Animation>(undefined);
  const nextFlash = useRef(0);

  useEffect(() => {
    const previous = last.current;
    last.current = { symbol, price };
    if (!motion || symbol !== previous.symbol || price === undefined) {
      flash.current?.cancel();
      return;
    }
    const node = marker.current;
    const now = performance.now();
    if (!node?.animate || price === previous.price || now < nextFlash.current) return;
    const before = Number(previous.price);
    const after = Number(price);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) return;

    node.dataset.direction = after > before ? 'up' : 'down';
    nextFlash.current = now + 1500;
    flash.current = node.animate([{ opacity: .23 }, { opacity: 0 }], { duration: 360, easing: 'ease-out' });
  }, [motion, price, symbol]);

  useEffect(() => () => flash.current?.cancel(), []);

  return <i className="quote-flash" ref={marker} aria-hidden="true" />;
});

export const EquityTicker = memo(function EquityTicker({ amount }: { amount?: string }) {
  const animated = useMotion();
  if (!animated || amount === undefined || !Number.isFinite(Number(amount))) {
    return <strong className="equity-amount">{numberText(amount)}</strong>;
  }

  return <NumberTicker className="equity-amount" textClassName="equity-digit" value={Number(amount)} decimals={2}
    locale="en-US" fontSize={19} duration={240} stagger={12} />;
});
