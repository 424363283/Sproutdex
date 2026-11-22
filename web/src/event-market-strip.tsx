import { Button } from 'antd';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { EventAssetIcon } from './event-asset-icon';
import { eventPairSuffix, eventRateRangeText, type EventAsset, type EventRateRanges, type EventSymbol } from './event-contracts-api';

type Props = {
  assets: EventAsset[];
  ranges: EventRateRanges;
  selected: EventSymbol;
  onSelect: (symbol: EventSymbol) => void;
};

export function EventMarketStrip({ assets, ranges, selected, onSelect }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  function updateEdges() {
    const element = viewport.current;
    if (!element) return;
    const left = element.scrollLeft > 1;
    const right = element.scrollWidth - element.clientWidth - element.scrollLeft > 1;
    setEdges(previous => previous.left === left && previous.right === right ? previous : { left, right });
  }

  useLayoutEffect(() => {
    if (!viewport.current || !content.current) return;
    const observer = new ResizeObserver(updateEdges);
    observer.observe(viewport.current);
    observer.observe(content.current);
    updateEdges();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    const tile = content.current?.querySelector('[aria-pressed="true"]');
    if (!element || !tile) return;
    const view = element.getBoundingClientRect();
    const card = tile.getBoundingClientRect();
    // Keep the selection clear of the overlaid navigation buttons.
    if (card.left < view.left + 40) element.scrollLeft += card.left - view.left - 40;
    else if (card.right > view.right - 40) element.scrollLeft += card.right - view.right + 40;
    updateEdges();
  }, [selected]);

  function scroll(direction: -1 | 1) {
    const element = viewport.current;
    if (!element) return;
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    element.scrollBy({ left: direction * element.clientWidth * .75, behavior });
  }

  return <section className="event-market-strip" aria-label="事件合约快捷切换">
    <div className="event-market-viewport" ref={viewport} onScroll={updateEdges}>
      <div className="event-market-cards" ref={content}>
        {assets.map(asset => <button type="button" key={asset.symbol} className="event-market-card"
          aria-pressed={asset.symbol === selected} onClick={() => onSelect(asset.symbol)}>
          <EventAssetIcon symbol={asset.symbol} />
          <span className="event-market-card-detail">
            <strong>{asset.symbol}<span>{eventPairSuffix}</span></strong>
            <small><span className="sr-only">净赔付率 </span>{eventRateRangeText(ranges.get(asset.symbol))}</small>
          </span>
        </button>)}
      </div>
    </div>
    {edges.left && <Button className="event-market-arrow" data-direction="left" icon={<ChevronLeft size={18} />}
      aria-label="向左浏览标的" onClick={() => scroll(-1)} />}
    {edges.right && <Button className="event-market-arrow" data-direction="right" icon={<ChevronRight size={18} />}
      aria-label="向右浏览标的" onClick={() => scroll(1)} />}
  </section>;
}
