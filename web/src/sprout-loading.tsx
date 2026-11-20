import type { CSSProperties } from 'react';
import sproutLoader from './sprout-loader.svg?no-inline';
import sproutMark from './sprout-mark.svg';

export function SproutIndicator({ size, className, style }: { size: number; className?: string; style?: CSSProperties }) {
  return <picture className={className} style={{ ...style, display: 'block', width: size, height: size, flex: 'none' }}>
    <source media="(prefers-reduced-motion: reduce)" srcSet={sproutMark} />
    <img src={sproutLoader} width={size} height={size} style={{ display: 'block' }} alt="" />
  </picture>;
}
