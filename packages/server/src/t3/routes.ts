// /api/t3/*: the card owner's Terminal 3 lane. Mounted INSIDE apiRoutes, so the same
// Privy/admin bearer middleware runs first; every route here is pinned to the
// authenticated owner (boundUser). Secrets never pass through: the vault record goes
// browser -> this server -> sidecar -> enclave in one request and is not persisted here.

import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { UserRow } from "@t3spend/engine";
import type { AppDeps } from "../deps";
import { ForbiddenError } from "../api/forbidden";
import { BridgeError } from "./bridge";

type AuthCtx = { kind: "admin" } | { kind: "privy"; did: string };
type Ctx = Context<{ Variables: { auth: AuthCtx } }>;

export const T3_FUNCTIONS = ["resolve-payee", "fetch"] as const;

export function t3Routes(deps: AppDeps, boundUser: (c: Ctx) => UserRow): Hono<{ Variables: { auth: AuthCtx } }> {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();

  const handle = async (c: Ctx, fn: () => Promise<unknown>) => {
    try {
      return c.json((await fn()) as never);
    } catch (e) {
      if (e instanceof RawResponse) return c.body(e.body);
      if (e instanceof ForbiddenError) return c.json({ status: "error", message: e.message }, 403);
      if (e instanceof BridgeError) {
        return c.json(e.toJSON(), (e.status === 409 ? 409 : e.status >= 500 ? 502 : e.status) as ContentfulStatusCode);
      }
      if (e instanceof ClientError) return c.json({ status: "error", message: e.message }, e.status as ContentfulStatusCode);
      return c.json({ status: "error", message: e instanceof Error ? e.message : String(e) }, 500);
    }
  };

  const bridge = () => {
    if (!deps.bridge) throw new ClientError(503, "Terminal 3 lane disabled (T3_BRIDGE_TOKEN unset)");
    return deps.bridge;
  };

  /** Owner view: DB binding + live sidecar state (a dropped sidecar session reads as connected:false). */
  const statusFor = async (user: UserRow) => {
    const row = deps.t3.getOwnerByUser(user.id);
    const base = {
      enabled: !!deps.bridge,
      did: row?.did ?? null,
      enrolled: !!row?.enrolled_at,
      funded_credits: row?.funded_credits ?? null,
      grant: row?.grant_json ? (JSON.parse(row.grant_json) as unknown) : null,
      agent_did: process.env.AGENT_DID?.trim() || null,
      contract_version: null as string | null,
      contract: null as string | null,
    };
    if (!row || !deps.bridge) return { ...base, connected: false, balance: null };
    const live = await deps.bridge.owner(row.did);
    if (live.connected && JSON.stringify(live.grant) !== row.grant_json) deps.t3.setGrant(user.id, live.grant);
    return { ...base, connected: live.connected, balance: live.balance, grant: live.connected ? live.grant : base.grant };
  };

  app.get("/status", (c) => handle(c, () => statusFor(boundUser(c))));

  // Step 1: the sidecar opens a T3N session for the owner's wallet and returns the SIWE
  // text the Privy embedded wallet must personal_sign.
  app.post("/connect/start", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      return bridge().connectStart(user.address);
    }),
  );

  // Step 2: the signature goes back; the node returns the owner's DID. First time only:
  // org membership + the welcome credit (recorded, so it never runs twice for a user).
  app.post("/connect/finish", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      const body = (await c.req.json()) as { session_id?: string; signature?: string };
      if (!body.session_id || !body.signature) throw new ClientError(400, "session_id and signature required");
      const r = await bridge().connectFinish(body.session_id, body.signature);
      if (r.address.toLowerCase() !== user.address.toLowerCase()) {
        throw new ClientError(403, "the signing wallet is not this account's wallet");
      }
      const prior = deps.t3.getOwnerByDid(r.did);
      if (prior && prior.user_id !== user.id) throw new ClientError(409, "this DID is already bound to another account");
      let row = deps.t3.upsertOwner(user.id, r.did, r.address);
      let enrol_error: string | null = null;
      if (!row.enrolled_at) {
        try {
          const e = await bridge().enroll(r.did);
          deps.t3.markEnrolled(user.id, e.funded_credits, e.seq_no);
          row = deps.t3.getOwnerByUser(user.id)!;
        } catch (e) {
          // connected but not funded: surface it, let the owner retry from the UI
          enrol_error = e instanceof Error ? e.message : String(e);
        }
      }
      return { ...(await statusFor(user)), enrol_error };
    }),
  );

  // Retry enrolment (membership + welcome credit) when the first attempt failed. Still once.
  app.post("/enroll", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      const row = deps.t3.getOwnerByUser(user.id);
      if (!row) throw new ClientError(409, "connect first");
      if (!row.enrolled_at) {
        const e = await bridge().enroll(row.did);
        deps.t3.markEnrolled(user.id, e.funded_credits, e.seq_no);
      }
      return statusFor(user);
    }),
  );

  const ownerDid = (c: Ctx) => {
    const row = deps.t3.getOwnerByUser(boundUser(c).id);
    if (!row) throw new ClientError(409, "connect your Terminal 3 identity first");
    return row.did;
  };

  app.post("/vault", (c) =>
    handle(c, async () => {
      const did = ownerDid(c);
      const body = (await c.req.json()) as { record?: unknown };
      if (!body.record || typeof body.record !== "object") throw new ClientError(400, "record required");
      return bridge().storeVault(did, body.record);
    }),
  );

  app.delete("/vault", (c) => handle(c, () => bridge().forgetVault(ownerDid(c))));

  app.post("/grant", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      const did = ownerDid(c);
      const body = (await c.req.json()) as { functions?: string[]; allowed_hosts?: string[] };
      const functions = (body.functions ?? [...T3_FUNCTIONS]).filter((f) => (T3_FUNCTIONS as readonly string[]).includes(f));
      if (!functions.length) throw new ClientError(400, "grant at least one of resolve-payee, fetch");
      const hosts = (body.allowed_hosts ?? []).map((h) => String(h).trim().toLowerCase()).filter(Boolean);
      const r = await bridge().grant(did, functions, hosts);
      deps.t3.setGrant(user.id, r.grant);
      return statusFor(user);
    }),
  );

  app.post("/revoke", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      await bridge().revoke(ownerDid(c));
      deps.t3.setGrant(user.id, null);
      return statusFor(user);
    }),
  );

  app.post("/disconnect", (c) =>
    handle(c, async () => {
      const user = boundUser(c);
      await bridge().disconnect(ownerDid(c));
      return statusFor(user);
    }),
  );

  // The owner's own slice of the org activity log, straight from the node, newest first.
  app.get("/activity", (c) =>
    handle(c, async () => {
      const did = ownerDid(c);
      const before = Number(c.req.query("before_seq")) || undefined;
      const limit = Math.min(Number(c.req.query("limit")) || 50, 200);
      return bridge().activity({ did, before_seq: before, limit });
    }),
  );

  // ---- traction (admin token only): real usage, per unique owner DID ----
  // Sources: t3_usage (mirrored org activity log, demo rows excluded) and t3_owners
  // (enrolment = credits moved to that DID). JSON by default, ?format=csv for a sheet.
  app.get("/traction", (c) =>
    handle(c, async () => {
      if (c.get("auth").kind !== "admin") throw new ClientError(403, "admin token required");
      const rows = deps.t3.listUsage({ limit: 100_000 });
      const owners = deps.t3.listOwners();
      const byDid = new Map<string, { did: string; calls: number; agent_calls: number; success: number; denied: number; first_ms: number; last_ms: number; functions: Record<string, number>; funded_credits: number; enrolled_at: number | null }>();
      for (const o of owners) {
        byDid.set(o.did, { did: o.did, calls: 0, agent_calls: 0, success: 0, denied: 0, first_ms: 0, last_ms: 0, functions: {}, funded_credits: o.funded_credits ?? 0, enrolled_at: o.enrolled_at });
      }
      for (const r of rows) {
        const d = byDid.get(r.on_behalf_of) ?? { did: r.on_behalf_of, calls: 0, agent_calls: 0, success: 0, denied: 0, first_ms: 0, last_ms: 0, functions: {}, funded_credits: 0, enrolled_at: null };
        d.calls++;
        if (r.caller_type === "agent") d.agent_calls++;
        if (r.outcome === "success") d.success++;
        else d.denied++;
        d.functions[r.function] = (d.functions[r.function] ?? 0) + 1;
        d.first_ms = d.first_ms ? Math.min(d.first_ms, r.timestamp_ms) : r.timestamp_ms;
        d.last_ms = Math.max(d.last_ms, r.timestamp_ms);
        byDid.set(r.on_behalf_of, d);
      }
      const perDid = [...byDid.values()].sort((a, b) => b.calls - a.calls);
      const summary = {
        generated_at: new Date().toISOString(),
        owners_connected: owners.length,
        owners_enrolled: owners.filter((o) => o.enrolled_at).length,
        unique_dids_with_activity: perDid.filter((d) => d.calls > 0).length,
        unique_dids_with_agent_success: perDid.filter((d) => d.agent_calls > 0 && d.success > 0).length,
        total_calls: rows.length,
        total_agent_calls: rows.filter((r) => r.caller_type === "agent").length,
        credits_moved_to_owners: owners.reduce((s, o) => s + (o.funded_credits ?? 0), 0),
        source: "t3_usage mirror of the T3N org activity log (demo rows excluded) + t3_owners enrolment ledger",
      };
      if (c.req.query("format") === "csv") {
        const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const lines = [
          ["did", "calls", "agent_calls", "success", "denied", "functions", "funded_credits", "enrolled_at", "first_call", "last_call"].join(","),
          ...perDid.map((d) =>
            [d.did, d.calls, d.agent_calls, d.success, d.denied, Object.entries(d.functions).map(([k, v]) => `${k}:${v}`).join(";"), d.funded_credits, d.enrolled_at ? new Date(d.enrolled_at * 1000).toISOString() : "", d.first_ms ? new Date(d.first_ms).toISOString() : "", d.last_ms ? new Date(d.last_ms).toISOString() : ""]
              .map(esc)
              .join(","),
          ),
        ];
        c.header("content-type", "text/csv; charset=utf-8");
        c.header("content-disposition", `attachment; filename="t3spend-traction-${summary.generated_at.slice(0, 10)}.csv"`);
        throw new RawResponse(lines.join("\n"));
      }
      return { summary, per_did: perDid, recent: rows.slice(0, 200) };
    }),
  );

  return app;
}

/** Escape hatch for a non-JSON body through `handle`. */
class RawResponse extends Error {
  body: string;
  constructor(body: string) {
    super("raw");
    this.body = body;
  }
}

class ClientError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
