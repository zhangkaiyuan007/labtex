// Skeleton (DESIGN §4.7 "加载中：3 行骨架，--lt-bg-muted"): static placeholder blocks while data loads.
// Static on purpose: DESIGN specifies no shimmer, and nothing should move without a reason (§3.10).

import type { CSSProperties } from 'react';
import './Skeleton.css';
import { cx } from './internal.ts';

export interface SkeletonProps {
  /** Number of text lines; the last one is shorter so the block reads as a paragraph. */
  lines?: number;
  /** Line height in px (the text style the skeleton stands in for), default 16. */
  lineHeight?: number;
  /** A single block of this size instead of lines (avatars, tiles, thumbnails). */
  width?: number | string;
  height?: number | string;
  circle?: boolean;
  className?: string;
  /** Accessible label; the skeleton is a busy placeholder for this content. */
  label?: string;
}

export function Skeleton({ lines = 1, lineHeight = 16, width, height, circle = false, className, label = '正在加载' }: SkeletonProps) {
  if (width !== undefined || height !== undefined || circle) {
    const style: CSSProperties = { width: width ?? height, height: height ?? width };
    return <span className={cx('lt-skeleton-block', className)} data-circle={circle || undefined} style={style} role="status" aria-label={label} aria-busy="true" />;
  }
  const rows = Math.max(1, Math.floor(lines));
  return (
    <span className={cx('lt-skeleton', className)} role="status" aria-label={label} aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <span
          key={i}
          className="lt-skeleton-line"
          data-last={rows > 1 && i === rows - 1 ? '' : undefined}
          style={{ height: Math.round(lineHeight * 0.75), marginBlock: Math.round(lineHeight * 0.125) }}
        />
      ))}
    </span>
  );
}
