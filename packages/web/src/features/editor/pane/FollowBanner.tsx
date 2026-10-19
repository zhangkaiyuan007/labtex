// The follow banner (DESIGN §2.4 跟随提示条; Twitch's "Chat paused" pill): 32 high, centred at the top of the
// editor content, 12 below the format toolbar, in the .lt-overlay scope. One button:
//   following  "正在跟随 张三 · §3.2"          click: stop following
//   paused     "跟随已暂停 · 点此回到 张三"     click: resume
//   moved      "张三 已移到 §4 · 点此跟上"      click: resume
//   left       "张三 已离开"                    (no action; disappears after 3 s)
// "Esc 退出" is shown while following or paused.

import { T } from '../../../app/testids.ts';
import { Avatar } from '../../../app/ui/index.ts';
import type { ColorIndex } from '@labtex/shared';
import { bannerText, type FollowState } from '../follow/machine.ts';

export interface FollowBannerProps {
  state: FollowState;
  onClick(): void;
}

export function FollowBanner({ state, onClick }: FollowBannerProps) {
  const text = bannerText(state);
  const target = state.target;
  if (!text || !target) return null;
  const active = state.phase === 'following' || state.phase === 'paused';
  const user = { name: target.name, colorIndex: target.colorIndex as ColorIndex };
  const content = (
    <>
      <Avatar user={user} size={20} decorative />
      <span className="lt-follow-text">{text}</span>
      {active && <span className="lt-follow-esc">Esc 退出</span>}
    </>
  );
  return (
    <div className="lt-follow-banner lt-overlay" data-testid={T.followBanner} data-phase={state.phase} role="status">
      {active ? (
        <button type="button" className="lt-follow-pill" onClick={onClick}>
          {content}
        </button>
      ) : (
        <div className="lt-follow-pill">{content}</div>
      )}
    </div>
  );
}
