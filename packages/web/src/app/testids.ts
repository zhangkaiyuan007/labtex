// e2e selectors (ARCH §8.10): every WP must put these on its elements as data-testid. Frozen by WP0;
// the block below is ARCH §8.10 verbatim (a test compares it with the document).

export const T = {
  loginUser: 'login-username', loginPassword: 'login-password', loginSubmit: 'login-submit',
  inviteUsername: 'invite-username', inviteDisplayName: 'invite-display-name', invitePassword: 'invite-password', inviteAccept: 'invite-accept',
  channel: (id: number) => `channel-${id}`, topic: (id: number) => `topic-${id}`, topicNew: 'topic-new', topicAll: 'topic-all', channelJoin: 'channel-join',
  composer: 'composer', composerSend: 'composer-send', message: (id: number) => `msg-${id}`, quoteJump: 'msg-quote-jump',
  livePaper: (projectId: number) => `live-paper-${projectId}`,
  projectNew: 'project-new', projectName: 'project-name',
  fileItem: (path: string) => `file-${path}`, fileAvatar: (path: string, userId: number) => `file-avatar-${path}-${userId}`,
  editor: 'editor', outlineItem: (line: number) => `outline-${line}`, outlineAvatar: (line: number, userId: number) => `outline-avatar-${line}-${userId}`,
  presenceAvatar: (userId: number) => `presence-${userId}`, follow: (userId: number) => `follow-${userId}`, followBanner: 'follow-banner',
  sendToChannel: 'send-to-channel', addComment: 'add-comment',
  compile: 'compile', compileMenu: 'compile-menu', compileStatus: 'compile-status', includeOnlyBanner: 'include-only-banner',
  pdfViewer: 'pdf-viewer', logEntry: (i: number) => `log-${i}`, synctexForward: 'synctex-forward',
  reviewPanel: 'review-panel', thread: (id: number) => `thread-${id}`, threadReply: 'thread-reply', threadResolve: 'thread-resolve', threadsDetached: 'threads-detached',
  history: 'history', commit: (sha: string) => `commit-${sha.slice(0, 7)}`, saveVersion: 'save-version', restore: 'restore',
  offlineBanner: 'offline-banner', notifyPrompt: 'notify-prompt', chatPanel: 'chat-panel', promotedThreadPill: 'promoted-thread-pill',
} as const;
