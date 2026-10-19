// ConnectionIndicator (REQUIREMENTS "访问速度", latency-verify.md G5): three signal bars for the quality in
// app/stores/net.ts, with a tooltip "延迟 42 ms · 良好" (offline: "离线"). WP3 puts it in the workspace top
// bar; the round trips come from the NetPing loop of the project's collab session, so outside a project it
// only knows online / offline.
//
// DESIGN has no section for it yet (recorded in docs/wp/WP0.5-web.md). Look, from tokens only: a 16px box,
// bars 3px wide and 4 / 7 / 10px high, 2px apart; good = three bars in --lt-success, fair = two in
// --lt-warning, poor = one in --lt-danger, offline = none lit; unlit bars --lt-bg-muted-strong.

import type { NetQuality } from '@labtex/shared';
import { useNet } from '../stores/net.ts';
import type { Placement } from './floating.tsx';
import { cx } from './internal.ts';
import { Tooltip } from './Tooltip.tsx';
import './ConnectionIndicator.css';

export const NET_QUALITY_LABELS: Record<NetQuality, string> = {
  good: '良好',
  fair: '一般',
  poor: '较差',
  offline: '离线',
};

const LIT_BARS: Record<NetQuality, number> = { good: 3, fair: 2, poor: 1, offline: 0 };

/** Tooltip and accessible name: "延迟 42 ms · 良好", "正在测量延迟 · 良好" before the first pong, "离线". */
export function connectionLabel(quality: NetQuality, rttMs: number | null): string {
  if (quality === 'offline') return NET_QUALITY_LABELS.offline;
  const rtt = rttMs === null ? '正在测量延迟' : `延迟 ${Math.round(rttMs)} ms`;
  return `${rtt} · ${NET_QUALITY_LABELS[quality]}`;
}

export interface ConnectionIndicatorProps {
  className?: string;
  tooltipPlacement?: Placement;
}

export function ConnectionIndicator({ className, tooltipPlacement = 'bottom' }: ConnectionIndicatorProps) {
  const quality = useNet(s => s.quality);
  const rttMs = useNet(s => s.rttMs);
  const label = connectionLabel(quality, rttMs);
  const lit = LIT_BARS[quality];
  return (
    <Tooltip content={label} placement={tooltipPlacement} describe={false}>
      {/* Focusable so keyboard users can open the tooltip with the exact round trip. */}
      <span className={cx('lt-netq', className)} role="img" aria-label={label} data-quality={quality} tabIndex={0}>
        {[1, 2, 3].map(n => (
          <span key={n} className="lt-netq-bar" data-bar={n} data-lit={n <= lit ? '' : undefined} />
        ))}
      </span>
    </Tooltip>
  );
}
