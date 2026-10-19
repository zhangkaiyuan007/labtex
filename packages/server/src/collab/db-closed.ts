// Whether core's database handle has been closed. Timers of the collaboration layer and the GC can fire after
// a shutdown or a simulated crash (testing/server.ts crash()); they check this instead of failing noisily.
// The Db contract has no such member; the SQLite implementation (db/db.ts) exposes `closed`.

export function isDbClosed(db: unknown): boolean {
  return (db as { closed?: unknown }).closed === true;
}
