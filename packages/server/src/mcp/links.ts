// get_pdf_link (ARCH §7.7): a short-lived URL to one build's PDF that works without a token, so an agent can
// `curl -o paper.pdf <url>` and read it. The link names nothing but a random id; it is kept in memory for
// LINK_TTL_MS, and the owner must still be able to read the paper when it is used.

import { randomBytes } from 'node:crypto';

export const LINK_TTL_MS = 15 * 60_000;
const MAX_LINKS = 1000;

export interface PdfLink { userId: number; projectId: number; buildId: string; filename: string; expiresAt: number }

export class PdfLinks {
  readonly #links = new Map<string, PdfLink>();
  readonly #origin: string;
  readonly #now: () => number;

  constructor(origin: string, now: () => number = Date.now) {
    this.#origin = origin;
    this.#now = now;
  }

  /** `<origin>/mcp/pdf/<id>/<name>.pdf`. */
  create(userId: number, projectId: number, buildId: string, paperName: string): string {
    this.#sweep();
    const id = randomBytes(24).toString('base64url');
    const filename = `${paperName.replace(/[\\/\p{Cc}"%?#]+/gu, '_').slice(0, 80) || `paper-${projectId}`}.pdf`;
    this.#links.set(id, { userId, projectId, buildId, filename, expiresAt: this.#now() + LINK_TTL_MS });
    return `${this.#origin}/mcp/pdf/${id}/${encodeURIComponent(filename)}`;
  }

  get(id: string): PdfLink | null {
    const l = this.#links.get(id);
    if (!l) return null;
    if (l.expiresAt <= this.#now()) {
      this.#links.delete(id);
      return null;
    }
    return l;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, l] of this.#links) if (l.expiresAt <= now) this.#links.delete(id);
    while (this.#links.size >= MAX_LINKS) this.#links.delete(this.#links.keys().next().value!);
  }
}
