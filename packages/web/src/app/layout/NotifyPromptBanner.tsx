// Notification permission bar (DESIGN §2.2, ARCH §8.12). WP2 renders it under the channel header, WP3
// under the workspace top bar; it shows itself only after the first @ while permission is undecided.
// 40 high, selected-tint background, 16px bell, 13/18 text, [开启] primary sm, [不再提示] ghost sm, ✕ 24.

import { Bell, X } from 'lucide-react';
import { dismissNotifyPrompt, enableNotifications, neverAskNotifications, useNotifyStore } from '../notify.ts';
import { T } from '../testids.ts';
import { Button } from '../ui/Button.tsx';
import { IconButton } from '../ui/IconButton.tsx';
import './layout.css';

export function NotifyPromptBanner() {
  const visible = useNotifyStore(s => s.promptVisible);
  if (!visible) return null;
  return (
    <div className="lt-notify-bar" role="region" aria-label="桌面通知" data-testid={T.notifyPrompt}>
      <Bell className="lt-notify-bar-icon" aria-hidden="true" />
      <span className="lt-notify-bar-text">有人 @ 了你。开启桌面通知，不开着这个标签页也能收到。</span>
      <Button variant="primary" size="sm" onClick={() => void enableNotifications()}>
        开启
      </Button>
      <Button variant="ghost" size="sm" onClick={neverAskNotifications}>
        不再提示
      </Button>
      <IconButton label="关闭" icon={<X />} size="xs" onClick={dismissNotifyPrompt} />
    </div>
  );
}
