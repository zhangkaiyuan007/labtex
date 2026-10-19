// Following a link from the pop-out discussion window (`/p/:projectId/chat`, ARCH §8.1): workspace and
// channel URLs open in the window that popped it out, which is where the editor is; anywhere else (or
// when that window is gone) they open here.

import { navigate } from '../../../app/links.ts';

const POPOUT_PATH = /^\/p\/\d+\/chat\/?$/;

export function openInMain(url: string): void {
  const inPopout = typeof location !== 'undefined' && POPOUT_PATH.test(location.pathname);
  const opener = inPopout ? (window.opener as Window | null) : null;
  if (opener && !opener.closed) {
    try {
      opener.location.assign(url);
      opener.focus();
      return;
    } catch {
      // an opener we may not touch: fall through to this window
    }
  }
  navigate(url);
}
