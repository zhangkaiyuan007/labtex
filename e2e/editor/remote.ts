// A remote collaborator that is not a browser: a Hocuspocus client in the test process, signed in with a seeded
// user's session token (core accepts the token itself in place of the session cookie, as WP3's server tests do).
// It types into one file, moves its caret in the file awareness, records its input bursts in Y.Array('recent')
// and keeps a project presence, as an editor tab would — so the page under test receives exactly the traffic of
// a person typing elsewhere, while its own machine renders nothing for them. (Browser contexts as remote typists
// would also make this machine paint three more editors, which is not what "remote" means for a latency
// measurement.)

import { readFileSync } from 'node:fs';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import {
  awarenessColors, fileDoc, presenceDoc, SESSION_COOKIE, YDOC_RECENT, YDOC_TEXT,
  type AwarenessUser, type ProjectPresenceState, type RecentEdit, type RelPosJSON,
} from '@labtex/shared';
import * as Y from 'yjs';
import { BASE_URL, SEED_USERS, seededUsers, storageStatePath, type SeedName } from '../harness/env.ts';

/** How often the presence cursor goes out while typing (ARCH §5.3: cursor throttled to 250 ms). */
const PRESENCE_CURSOR_MS = 250;
/** How often lastInputAt goes out (ARCH §5.3: at most every 15 s). */
const LAST_INPUT_MS = 15_000;

function sessionToken(name: SeedName): string {
  const state = JSON.parse(readFileSync(storageStatePath(name), 'utf8')) as { cookies: { name: string; value: string }[] };
  const cookie = state.cookies.find(c => c.name === SESSION_COOKIE);
  if (!cookie) throw new Error(`no ${SESSION_COOKIE} cookie in ${name}'s storageState`);
  return cookie.value;
}

const relJSON = (text: Y.Text, index: number, assoc = 0) =>
  Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index, assoc)) as RelPosJSON;

export class RemoteTypist {
  readonly name: SeedName;
  readonly text: Y.Text;
  #socket: HocuspocusProviderWebsocket;
  #file: HocuspocusProvider;
  #presence: HocuspocusProvider;
  #recent: Y.Array<RecentEdit>;
  #userId: number;
  #fileId: number;
  #lastPresenceAt = 0;
  #lastInputSentAt = 0;
  /** The open input burst: its line, and where it started (sticking to the character before it). */
  #burst: { marker: string; start: Y.RelativePosition } | null = null;

  private constructor(name: SeedName, userId: number, socket: HocuspocusProviderWebsocket, file: HocuspocusProvider, presence: HocuspocusProvider, fileId: number) {
    this.name = name;
    this.#userId = userId;
    this.#socket = socket;
    this.#file = file;
    this.#presence = presence;
    this.#fileId = fileId;
    this.text = file.document.getText(YDOC_TEXT);
    this.#recent = file.document.getArray<RecentEdit>(YDOC_RECENT);
  }

  /** Connects `name` to the paper's presence and to one file, and waits for the file's first sync. */
  static async connect(name: SeedName, projectId: number, fileId: number): Promise<RemoteTypist> {
    const token = sessionToken(name);
    const spec = SEED_USERS[name];
    const userId = seededUsers()[name].id;
    const user: AwarenessUser = { id: userId, name: spec.displayName, colorIndex: spec.colorIndex, ...awarenessColors(spec.colorIndex) };
    const tabId = `e2e-${name}-${Math.random().toString(36).slice(2, 8)}`;
    const socket = new HocuspocusProviderWebsocket({ url: `${BASE_URL.replace(/^http/, 'ws')}/collab` });
    const make = (docName: string) => {
      const provider = new HocuspocusProvider({ websocketProvider: socket, name: docName, document: new Y.Doc(), token });
      provider.attach();   // a shared socket does not attach its providers by itself (ARCH §5.5)
      return provider;
    };
    const presence = make(presenceDoc(projectId));
    const file = make(fileDoc(fileId));
    presence.awareness!.setLocalState({
      v: 1, user, tabId, fileId, cursor: null, section: null, viewport: null, mode: 'editing', pdfOpen: false,
      following: null, followPaused: false, lastInputAt: Date.now(),
    } satisfies ProjectPresenceState);
    file.awareness!.setLocalState({ user, tabId });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name}: file ${fileId} did not sync`)), 15_000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      if (file.isSynced) done();
      else file.on('synced', done);
    });
    return new RemoteTypist(name, userId, socket, file, presence, fileId);
  }

  /** Types `chars` at the end of the line that starts with `marker`, and puts the caret after them. */
  typeAtEndOf(marker: string, chars: string): void {
    const at = this.#lineEnd(marker);
    if (this.#burst?.marker !== marker) {
      this.endBurst();
      this.#burst = { marker, start: Y.createRelativePositionFromTypeIndex(this.text, at, -1) };
    }
    this.text.insert(at, chars);
    const head = relJSON(this.text, at + chars.length);
    this.#file.awareness!.setLocalStateField('cursor', { anchor: head, head });
    const now = Date.now();
    if (now - this.#lastPresenceAt >= PRESENCE_CURSOR_MS) {
      this.#lastPresenceAt = now;
      const line = this.text.toString().slice(0, at).split('\n').length;
      const cur = this.#presence.awareness!.getLocalState() as ProjectPresenceState;
      const lastInputAt = now - this.#lastInputSentAt >= LAST_INPUT_MS ? (this.#lastInputSentAt = now) : cur.lastInputAt;
      this.#presence.awareness!.setLocalState({ ...cur, cursor: { fileId: this.#fileId, head, line }, lastInputAt });
    }
  }

  /**
   * Ends the open input burst: one RecentEdit over what was typed since it began (`from` assoc 0, `to` assoc -1),
   * as an editor records after a 2 s pause (ARCH §5.3). The page under test then tints that range.
   */
  endBurst(): void {
    const burst = this.#burst;
    this.#burst = null;
    if (!burst) return;
    const from = Y.createAbsolutePositionFromRelativePosition(burst.start, this.text.doc!)?.index;
    const to = this.#lineEnd(burst.marker);
    if (from === undefined || to <= from) return;
    this.#recent.push([{ u: this.#userId, from: relJSON(this.text, from, 0), to: relJSON(this.text, to, -1), at: Date.now() }]);
  }

  destroy(): void {
    this.#file.destroy();
    this.#presence.destroy();
    this.#socket.destroy();
  }

  /** Index of the end of the line that starts with `marker`. */
  #lineEnd(marker: string): number {
    const s = this.text.toString();
    const start = s.startsWith(marker) ? 0 : s.indexOf(`\n${marker}`) + 1;
    if (start <= 0 && !s.startsWith(marker)) throw new Error(`${this.name}: no line starting with ${marker}`);
    const nl = s.indexOf('\n', start);
    return nl < 0 ? s.length : nl;
  }
}
