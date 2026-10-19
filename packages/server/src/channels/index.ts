// WP2 · 频道、话题、消息、附件、搜索、直播侧栏 — module entry (ARCH §2.4).
//
//   createChannels(deps)       the ChannelService other modules call (service.ts)
//   channelRoutes(app, deps)   §4.4 #25–#47, #89–#96, #98 (routes.ts)
//
// Both share one context per core (clock, event publisher, rate limits), kept per Deps object: main.ts
// builds the service first and mounts the routes later with the same deps. When a test replaces the
// service with a fake, the routes still get a context of their own.

import type { App } from '../http/app.ts';
import type { ChannelService, Deps } from '../contracts.ts';
import { createChannelCtx, type ChannelCtx, type ChannelOptions } from './context.ts';
import { registerChannelRoutes } from './routes.ts';
import { SqlChannelService } from './service.ts';

const contexts = new WeakMap<Deps, ChannelCtx>();

function ctxFor(deps: Deps, opts?: ChannelOptions): ChannelCtx {
  let ctx = contexts.get(deps);
  if (!ctx) contexts.set(deps, (ctx = createChannelCtx(deps, opts)));
  return ctx;
}

export function createChannels(deps: Deps, opts?: ChannelOptions): ChannelService {
  return new SqlChannelService(ctxFor(deps, opts));
}

/** §4.4 #25–47, #89–96, #98. */
export function channelRoutes(app: App, deps: Deps): void {
  registerChannelRoutes(app, deps, ctxFor(deps));
}

export { gcUnboundAttachments, sniffImage, UNBOUND_ATTACHMENT_TTL_MS } from './attachments.ts';
export { mentionedUsernames } from './mentions.ts';
export { snippetHtml } from './search.ts';
