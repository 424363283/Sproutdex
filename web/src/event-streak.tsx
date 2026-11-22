import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { CircleCheck, Sparkles, Trophy, Zap } from 'lucide-react';
import { eventPairSuffix, eventRequest, type EventNamespace, type EventSettlementProgress, type EventWinMilestone } from './event-contracts-api';
import './event-streak.css';

const levels = {
  three: { icon: CircleCheck, duration: 1100, color: '119, 233, 197', particles: 9 },
  five: { icon: Sparkles, duration: 1500, color: '185, 151, 255', particles: 20 },
  ten: { icon: Trophy, duration: 1900, color: '255, 208, 125', particles: 46 },
  ongoing: { icon: Zap, duration: 1050, color: '255, 208, 125', particles: 14 },
};
const reducedMotion = '(prefers-reduced-motion: reduce)';

function tierFor(wins: number) {
  if (wins > 10) return 'ongoing';
  if (wins === 10) return 'ten';
  return wins >= 5 ? 'five' : 'three';
}

export function useEventStreak(owner: string | undefined, namespace: EventNamespace, verified: boolean) {
  const [wins, setWins] = useState(0);
  const [queue, setQueue] = useState<EventWinMilestone[]>([]);
  const cursor = useRef<string | undefined>(undefined);
  const observed = useRef<string | undefined>(undefined);
  const milestone = verified ? queue[0] : undefined;

  useEffect(() => {
    if (verified) return;
    cursor.current = undefined;
    observed.current = undefined;
    setWins(0);
    setQueue([]);
  }, [verified]);

  const refresh = useCallback(async (latest: string | undefined, signal: AbortSignal) => {
    if (!owner || latest === undefined || observed.current === latest || signal.aborted) return;
    let after: string = cursor.current ?? latest;
    cursor.current = after;
    if (latest === '0') {
      observed.current = latest;
      return;
    }
    try {
      do {
        const query = after === '0' ? '' : '?cursor=' + encodeURIComponent(after);
        const progress = await eventRequest<EventSettlementProgress>('/settlements' + query, { owner, namespace, signal });
        if (signal.aborted) return;
        after = progress.cursor;
        cursor.current = after;
        setWins(progress.winStreak);
        if (progress.milestones.length) setQueue(current => current.concat(progress.milestones));
        if (!progress.more) {
          observed.current = latest;
          return;
        }
      } while (!signal.aborted);
    } catch {
      // Celebrations are retried with the next account refresh.
    }
  }, [owner, namespace]);

  useEffect(() => {
    if (!milestone) return;
    const duration = window.matchMedia(reducedMotion).matches ? 1250 : levels[tierFor(milestone.wins)].duration;
    const timer = window.setTimeout(() => setQueue(current => current.slice(1)), duration);
    return () => window.clearTimeout(timer);
  }, [milestone]);

  return { wins: verified ? milestone?.wins ?? wins : 0, milestone, refresh };
}

export function EventStreakCount({ wins }: { wins: number }) {
  return wins >= 3 ? <span className="event-streak-count" data-tier={tierFor(wins)} role="status">{wins} 连胜</span> : null;
}

function drawEffects(ctx: CanvasRenderingContext2D, width: number, height: number, tier: keyof typeof levels, progress: number) {
  ctx.clearRect(0, 0, width, height);
  const { color, particles } = levels[tier];
  const x = width / 2;
  const y = height / 2 + 3;
  const travel = 1 - (1 - progress) ** 3;
  const fade = 1 - progress;
  const size = Math.min(1.3, width / 460, height / 245);
  const circle = Math.PI * 2;
  const ink = (alpha: number) => `rgba(${color}, ${alpha})`;
  const ring = (radius: number, alpha: number, start = 0, length = circle) => {
    ctx.strokeStyle = ink(alpha);
    ctx.beginPath();
    ctx.arc(x, y, radius * size, start, start + length);
    ctx.stroke();
  };

  ctx.lineWidth = 1.25;
  if (tier === 'three') {
    ring(46 + travel * 43, .76 * fade);
  } else if (tier === 'five') {
    ring(54 + travel * 43, .87 * fade, progress * 3.1, 4.5);
    ring(69 + travel * 49, .48 * fade, 3.2 - progress * 2.9, 4.1);
  } else if (tier === 'ten') {
    ring(49 + travel * 79, .76 * fade);
    ring(72 + travel * 96, .32 * fade);
    for (let i = 0; i < 12; i++) {
      const angle = i * circle / 12 + .16;
      const radius = size * (61 + 34 * travel);
      const length = size * (11 + 24 * fade);
      ctx.strokeStyle = ink(.50 * fade);
      ctx.beginPath();
      ctx.moveTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius);
      ctx.lineTo(x + Math.cos(angle) * (radius + length), y + Math.sin(angle) * (radius + length));
      ctx.stroke();
    }
  } else {
    const start = x + (travel - .60) * width * .55;
    const trail = ctx.createLinearGradient(start - 91, y + 32, start + 78, y - 33);
    trail.addColorStop(0, ink(0));
    trail.addColorStop(.58, ink(.50 * fade));
    trail.addColorStop(1, ink(0));
    ctx.strokeStyle = trail;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(start - 112, y + 39);
    ctx.quadraticCurveTo(start - 16, y - 17, start + 102, y - 31);
    ctx.stroke();
  }

  for (let i = 0; i < particles; i++) {
    const angle = i * 2.399963;
    const reach = size * (49 + (81 + i * 23 % 63) * travel);
    const dot = 1.5 + i % 3 * .7;
    ctx.save();
    ctx.translate(x + Math.cos(angle) * reach, y + Math.sin(angle) * reach * .63 + progress ** 2 * (i % 6) * 3);
    ctx.rotate(angle + progress * (i % 5));
    ctx.fillStyle = tier === 'ten' && i % 5 === 2 ? `rgba(119, 233, 197, ${fade * .74})` : ink(.85 * fade);
    ctx.fillRect(-dot / 2, -dot / 2, dot, i % 4 ? dot : dot * 2.7);
    ctx.restore();
  }
}

export function EventStreakAnimation({ milestone }: { milestone: EventWinMilestone }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const tier = tierFor(milestone.wins);
  const { duration, icon: Icon } = levels[tier];

  useEffect(() => {
    const element = canvas.current;
    if (!element || window.matchMedia(reducedMotion).matches) return;
    const context = element.getContext('2d');
    if (!context) return;
    let width = 0, height = 0;
    const resize = () => {
      ({ width, height } = element.getBoundingClientRect());
      const density = Math.min(2, window.devicePixelRatio || 1);
      element.width = Math.round(width * density);
      element.height = Math.round(height * density);
      context.setTransform(density, 0, 0, density, 0, 0);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    let frame = 0;
    const started = performance.now();
    const draw = (now: number) => {
      const progress = Math.min(1, (now - started) / duration);
      if (width > 0 && height > 0) drawEffects(context, width, height, tier, progress);
      if (progress < 1) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [tier, duration, milestone.settlementId]);

  return <div className="event-streak-animation" data-tier={tier} aria-hidden="true" style={{ '--streak-duration': duration + 'ms' } as CSSProperties}>
    <canvas ref={canvas} />
    <div className="event-streak-result">
      <span className="event-streak-crest"><Icon size={22} /></span>
      <div className="event-streak-score"><strong>{milestone.wins}</strong><span>连胜</span></div>
      <span className="event-streak-label">{milestone.symbol}{eventPairSuffix} · 结算获胜</span>
    </div>
  </div>;
}
