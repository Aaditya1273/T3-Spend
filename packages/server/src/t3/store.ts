// T3 tables, riding the engine's sqlite database (same pattern as oauth/store.ts).
//   t3_owners: the card owner <-> T3N DID binding, the ONE-TIME enrolment record
//              (org membership + welcome credit), and the last known grant.
//   t3_usage:  a local mirror of the org activity log for the traction page. Rows are
//              copied from the node, never invented; `demo=1` marks seeded demo rows,
//              which every real metric and export excludes.

import type { Database } from "bun:sqlite";
import type { ActivityEntry } from "./bridge";

export type OwnerRow = {
  user_id: string;
  did: string;
  address: string;
  connected_at: number;
  enrolled_at: number | null;
  funded_credits: number | null;
  funded_seq: number | null;
  grant_json: string | null;
  grant_updated_at: number | null;
};

export type UsageRow = {
  seq_no: number;
  timestamp_ms: number;
  actor: string;
  on_behalf_of: string;
  caller_type: string;
  function: string;
  outcome: string;
  custom_json: string | null;
  demo: number;
};

export class T3Store {
  constructor(readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t3_owners (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        did TEXT NOT NULL UNIQUE,
        address TEXT NOT NULL,
        connected_at INTEGER NOT NULL,
        enrolled_at INTEGER,
        funded_credits REAL,
        funded_seq INTEGER,
        grant_json TEXT,
        grant_updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS t3_usage (
        seq_no INTEGER PRIMARY KEY,
        timestamp_ms INTEGER NOT NULL,
        actor TEXT NOT NULL,
        on_behalf_of TEXT NOT NULL,
        caller_type TEXT NOT NULL,
        function TEXT NOT NULL,
        outcome TEXT NOT NULL,
        custom_json TEXT,
        demo INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_t3_usage_owner ON t3_usage(on_behalf_of, timestamp_ms);
    `);
  }

  // ---- owners ----

  getOwnerByUser(userId: string): OwnerRow | null {
    return (this.db.query(`SELECT * FROM t3_owners WHERE user_id = $u`).get({ $u: userId }) as OwnerRow) ?? null;
  }

  getOwnerByDid(did: string): OwnerRow | null {
    return (this.db.query(`SELECT * FROM t3_owners WHERE did = $d`).get({ $d: did }) as OwnerRow) ?? null;
  }

  /** Bind (or re-bind after reconnect) a user to their DID. Enrolment state survives. */
  upsertOwner(userId: string, did: string, address: string): OwnerRow {
    this.db
      .query(
        `INSERT INTO t3_owners (user_id, did, address, connected_at) VALUES ($u, $d, $a, unixepoch())
         ON CONFLICT(user_id) DO UPDATE SET did = $d, address = $a, connected_at = unixepoch()`,
      )
      .run({ $u: userId, $d: did, $a: address });
    return this.getOwnerByUser(userId)!;
  }

  markEnrolled(userId: string, credits: number, seq: number): void {
    this.db
      .query(`UPDATE t3_owners SET enrolled_at = unixepoch(), funded_credits = $c, funded_seq = $s WHERE user_id = $u`)
      .run({ $u: userId, $c: credits, $s: seq });
  }

  setGrant(userId: string, grant: unknown | null): void {
    this.db
      .query(`UPDATE t3_owners SET grant_json = $g, grant_updated_at = unixepoch() WHERE user_id = $u`)
      .run({ $u: userId, $g: grant === null ? null : JSON.stringify(grant) });
  }

  listOwners(): OwnerRow[] {
    return this.db.query(`SELECT * FROM t3_owners ORDER BY connected_at`).all() as OwnerRow[];
  }

  /** The functions the owner last granted the agent (from the cached grant). */
  grantedFunctions(userId: string): Set<string> {
    const row = this.getOwnerByUser(userId);
    if (!row?.grant_json) return new Set();
    try {
      const g = JSON.parse(row.grant_json) as { functions?: string[] };
      return new Set(g.functions ?? []);
    } catch {
      return new Set();
    }
  }

  // ---- usage mirror ----

  upsertUsage(entries: ActivityEntry[], demo = 0): number {
    const q = this.db.query(
      `INSERT INTO t3_usage (seq_no, timestamp_ms, actor, on_behalf_of, caller_type, function, outcome, custom_json, demo)
       VALUES ($seq, $ts, $actor, $obo, $ct, $fn, $out, $custom, $demo)
       ON CONFLICT(seq_no) DO UPDATE SET outcome = $out, custom_json = $custom`,
    );
    const tx = this.db.transaction((rows: ActivityEntry[]) => {
      for (const e of rows) {
        q.run({
          $seq: e.seq_no,
          $ts: e.timestamp_ms,
          $actor: e.actor,
          $obo: e.on_behalf_of,
          $ct: e.caller_type,
          $fn: e.function,
          $out: e.outcome,
          $custom: e.custom ? JSON.stringify(e.custom) : null,
          $demo: demo,
        });
      }
    });
    tx(entries);
    return entries.length;
  }

  maxUsageSeq(): number {
    const r = this.db.query(`SELECT MAX(seq_no) AS m FROM t3_usage WHERE demo = 0`).get() as { m: number | null };
    return r.m ?? 0;
  }

  listUsage(opts: { onBehalfOf?: string; limit?: number; includeDemo?: boolean } = {}): UsageRow[] {
    const where = [opts.includeDemo ? "1=1" : "demo = 0", opts.onBehalfOf ? "on_behalf_of = $o" : "1=1"].join(" AND ");
    return this.db
      .query(`SELECT * FROM t3_usage WHERE ${where} ORDER BY seq_no DESC LIMIT $l`)
      .all({ $o: opts.onBehalfOf ?? "", $l: opts.limit ?? 500 } as never) as UsageRow[];
  }

  deleteDemoUsage(): number {
    return this.db.query(`DELETE FROM t3_usage WHERE demo = 1`).run().changes;
  }
}
