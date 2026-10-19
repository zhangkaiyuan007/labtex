// Cross-module constants: fixed by the architecture, used by more than one package or work package.
// Admin-tunable numbers do not belong here; they are RuntimeSettings (settings.ts).

// ---------- HTTP and sessions (§4.1, §4.2) ----------
export const SESSION_COOKIE = 'labtex_sid';
export const SESSION_MAX_AGE_S = 2_592_000;                 // 30 days, sliding
export const SESSION_RENEW_AFTER_MS = 3_600_000;            // last_used_at older than 1 h → extend
export const CSRF_HEADER = 'X-Labtex-Csrf';                 // value '1' on every non-GET/HEAD request
export const PASSWORD_MIN_LENGTH = 10;
export const TEMP_PASSWORD_LENGTH = 16;                     // admin reset-password
/** Path parameter formats (§4.1): anything else is a 404 before any lookup. */
export const BUILD_ID_RE = /^[0-9a-z]{8,11}-[0-9a-z]{4}$/;
export const GIT_SHA_RE = /^[0-9a-f]{40}$/;

// ---------- Abuse limits hard-coded by design (§4.1); quotas are settings ----------
export const LOGIN_RATE_PER_MIN = 10;                       // per (IP + username)
export const INVITE_LOOKUP_RATE_PER_MIN = 30;               // per IP
export const TYPING_MIN_INTERVAL_MS = 3000;                 // per (user + topic); extra calls dropped silently

// ---------- Messages and channels (§4.6, §8.8, DESIGN §4.6.5) ----------
export const MESSAGE_PAGE_SIZE = 50;                        // default and "load earlier" page
export const MESSAGE_PAGE_MAX = 100;
export const MESSAGE_DOM_LIMIT = 400;                       // timeline and discussion column keep at most this many rows
export const TYPING_TTL_MS = 5000;                          // a typing indicator disappears after this
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const QUOTE_MAX_CHARS = 4000;                        // TextAnchor.quotedText, truncated with '…'
export const TOPIC_PREVIEW_MAX_CHARS = 120;                 // Topic.lastMessage.preview
export const PROMOTED_PREVIEW_MAX_CHARS = 64;               // Message.promotedThread.preview
export const RECENT_TOPICS_DEFAULT = 50;
export const RECENT_TOPICS_MAX = 100;
export const SEARCH_LIMIT_MAX = 50;
export const CHANNEL_ATTACHMENTS_MAX = 100;
export const COMMENTS_DIGEST_WINDOW_MS = 300_000;           // comments_digest systemKey bucket (§4.7)

// ---------- Projects (§4.6, §11 WP3) ----------
export const PROJECT_SEARCH_MIN_QUERY = 2;
export const PROJECT_SEARCH_MAX_HITS = 2000;
export const PROJECT_UNDELETE_DAYS = 7;                     // soft-deleted projects are purged after this
export const BUILDS_PAGE_DEFAULT = 20;
export const BUILDS_PAGE_MAX = 50;

// ---------- SSE (§5.6) ----------
export const SSE_PING_MS = 25_000;
export const SSE_REPLAY_MAX_EVENTS = 4096;
export const SSE_REPLAY_MAX_AGE_MS = 600_000;
export const SSE_BACKLOG_MAX_EVENTS = 1000;                 // per connection, then the connection is closed
export const SSE_BACKLOG_MAX_BYTES = 4 * 1024 * 1024;
export const PRESENCE_OFFLINE_GRACE_MS = 30_000;            // user.presence online=false after the last connection

// ---------- Collaboration (§5.1, §5.3, §5.4, §5.7) ----------
export const FILE_PROVIDER_LRU = 8;                         // file: providers kept open per tab
export const AWARENESS_STATE_MAX_BYTES = 4096;              // serialized, per client state
export const WS_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const PRESENCE_THROTTLE_MS = 1000;                   // server-side presence.project aggregation
export const PRESENCE_IDLE_SCAN_MS = 15_000;
export const CURSOR_THROTTLE_MS = 250;                      // presence cursor and viewport updates
export const LAST_INPUT_THROTTLE_MS = 15_000;               // presence lastInputAt updates
export const FOLLOW_LOST_AFTER_MS = 3000;                   // followed user gone from presence this long → ended
export const FOLLOW_CURSOR_RECENT_MS = 300;                 // follow the caret (not the viewport) when input is this fresh
export const RECENT_EDIT_BURST_GAP_MS = 2000;               // a pause this long ends an insertion burst
export const RECENT_EDITS_MAX = 500;                        // Y.Array('recent') length cap
export const SYNC_WAIT_BEFORE_COMPILE_MS = 1000;            // waitForSynced before manual compile, quote, comment

// ---------- Compile (§6.6, §6.13) ----------
export const WORKER_HEALTH_INTERVAL_MS = 5000;
export const WORKER_HEALTH_FAILURES_DOWN = 2;
export const WORKER_JOB_TIMEOUT_GRACE_MS = 30_000;          // core HTTP timeout = limits.timeoutMs + this
export const LOG_ENTRIES_MAX = 500;
export const LOG_PARSE_MAX_BYTES = 4 * 1024 * 1024;
export const STDOUT_TAIL_MAX_BYTES = 8 * 1024;

// ---------- History (§7.4) ----------
export const COMMIT_SECTIONS_MAX = 8;
