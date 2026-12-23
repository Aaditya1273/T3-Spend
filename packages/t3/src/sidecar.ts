// The T3 sidecar: the ONLY process that holds T3N sessions. Loopback HTTP, JSON,
// bearer T3_BRIDGE_TOKEN. The Bun server (packages/server) talks to it; nothing else.
//
//   node --env-file-if-exists=../../.env src/sidecar.ts
//
// Sessions it owns:
//   tenant  (T3N_API_KEY)     register/maps happen in setup.ts; here: enrol owners,
//                              fund them, read the org activity log + usage feed
//   agent   (AGENT_API_KEY)    stateless invoke, pii_did = the owner
//   owners  (per DID, memory)  SIWE relayed to the owner's Privy wallet in the browser

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  T3nClient,
  SessionExpiredError,
  createEthAuthInput,
  fanOutGrant,
  getNodeUrl,
  invoke,
  toBaseUnits,
  type BoundGrant,
  type GetActivityLogOptions,
} from "@terminal3/t3n-sdk";
import { need, optional } from "./env.ts";
import { makeRelay, type Relay } from "./siwe.ts";
import { AGENT_FUNCTIONS, CONTRACT_VERSION, clientParts, describeFailure, tenantSession, type TenantSession } from "./session.ts";

const PORT = Number(optional("T3_SIDECAR_PORT") ?? 4072);
const TOKEN = need("T3_BRIDGE_TOKEN");
const SIWE_DOMAIN = optional("T3_SIWE_DOMAIN") ?? "localhost";
/** Credits moved from the tenant balance to each NEW owner DID, once (the server gates "once"). */
const OWNER_CREDITS = Number(optional("T3_OWNER_CREDITS") ?? 50);
const AGENT_DID = need("AGENT_DID");
const AGENT_API_KEY = need("AGENT_API_KEY");
const ORG_DID = need("ORG_DID");
const PENDING_TTL_MS = 5 * 60_000;

class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// ---- tenant session (lazy, re-created on expiry) ----
let tenantP: Promise<TenantSession> | undefined;
const tenant = () => (tenantP ??= tenantSession().catch((e) => { tenantP = undefined; throw e; }));
const withTenant = async <T>(fn: (s: TenantSession) => Promise<T>): Promise<T> => {
  try {
    return await fn(await tenant());
  } catch (e) {
    if (!(e instanceof SessionExpiredError)) throw e;
    tenantP = undefined;
    return fn(await tenant());
  }
};

// ---- owner sessions ----
type Owner = { t3n: T3nClient; address: string; did: string };
const owners = new Map<string, Owner>(); // did -> session
type Pending = { relay: Relay; auth: Promise<Owner>; address: string; expires: number };
const pending = new Map<string, Pending>();
const gc = () => {
  const t = Date.now();
  for (const [k, v] of pending) if (v.expires < t) { v.relay.reject(new Error("expired")); pending.delete(k); }
};

const owner = (did: string): Owner => {
  const o = owners.get(did);
  if (!o) throw new HttpError(409, "owner session not connected; connect again", { code: "not_connected" });
  return o;
};
const withOwner = async <T>(did: string, fn: (o: Owner) => Promise<T>): Promise<T> => {
  try {
    return await fn(owner(did));
  } catch (e) {
    if (e instanceof SessionExpiredError) {
      owners.delete(did);
      throw new HttpError(409, "owner session expired; connect again", { code: "session_expired" });
    }
    throw e;
  }
};

const contractOf = async () => (await tenant()).contract;

const grantView = (grants: BoundGrant[], contract: string) => {
  const mine = grants.filter((g) => g.grantee === AGENT_DID && g.contract_id === contract);
  if (!mine.length) return null;
  return {
    functions: mine.map((g) => g.function),
    allowed_hosts: [...new Set(mine.flatMap((g) => g.allowed_hosts ?? []))],
    window: mine[0]?.window ?? null,
  };
};

// ---- handlers ----
type Req = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> };

const routes: Array<[string, RegExp, (r: Req, m: RegExpMatchArray) => Promise<unknown>]> = [
  ["GET", /^\/status$/, async () =>
    withTenant(async (s) => {
      const bal = await s.t3n.getBalance();
      return {
        node: getNodeUrl(),
        tenant_did: s.tenantDid,
        org_did: ORG_DID,
        agent_did: AGENT_DID,
        contract: s.contract,
        contract_id: Number(optional("CONTRACT_ID")) || null,
        contract_version: CONTRACT_VERSION,
        balance: { available: bal.available, reserved: bal.reserved },
        owners_connected: owners.size,
      };
    })],

  // 1. start: open a T3N session for this wallet; the WASM asks for a signature and we
  //    return the SIWE text for the browser to personal_sign.
  ["POST", /^\/owner\/connect\/start$/, async ({ body }) => {
    gc();
    const address = String(body.address ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new HttpError(400, "address must be 0x + 40 hex");
    const relay = makeRelay(address, SIWE_DOMAIN);
    const t3n = new T3nClient({ ...(await clientParts()), handlers: { EthSign: relay.handler } });
    const auth = (async (): Promise<Owner> => {
      await t3n.handshake();
      const did = (await t3n.authenticate(createEthAuthInput(address))).value;
      return { t3n, address, did };
    })();
    auth.catch(() => {}); // surfaced at finish; never an unhandled rejection here
    const session_id = randomUUID();
    pending.set(session_id, { relay, auth, address, expires: Date.now() + PENDING_TTL_MS });
    const message = await Promise.race([
      relay.message,
      auth.then(() => { throw new Error("node did not ask for a signature"); }),
      new Promise<never>((_, j) => setTimeout(() => j(new HttpError(504, "node did not issue a challenge in time")), 30_000)),
    ]);
    return { session_id, message };
  }],

  // 2. finish: hand the wallet's signature back; the node verifies it and mints/returns the DID.
  ["POST", /^\/owner\/connect\/finish$/, async ({ body }) => {
    const p = pending.get(String(body.session_id ?? ""));
    if (!p || p.expires < Date.now()) throw new HttpError(400, "unknown or expired session_id");
    const sig = String(body.signature ?? "");
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new HttpError(400, "signature must be 65 bytes of 0x hex");
    p.relay.resolve(sig);
    const o = await Promise.race([
      p.auth,
      new Promise<never>((_, j) => setTimeout(() => j(new HttpError(504, "node did not finish authentication in time")), 30_000)),
    ]);
    pending.delete(String(body.session_id));
    owners.set(o.did, o);
    return { did: o.did, address: o.address };
  }],

  // Enrol a NEW owner: org membership (so delegation + funding are allowed) and the
  // one-time credit transfer. The server calls this once per DID and records it.
  ["POST", /^\/owner\/enroll$/, async ({ body }) => {
    const did = String(body.did ?? "");
    if (!/^did:t3n:[0-9a-f]{40}$/.test(did)) throw new HttpError(400, "did must be did:t3n:<40 hex>");
    return withTenant(async (s) => {
      try {
        await s.t3n.addOrganisationMember(ORG_DID, did);
      } catch (e) {
        if (!/already|exists|member/i.test(String((e as Error).message))) throw e;
      }
      const { seqNo } = await s.t3n.fundAgent(did, toBaseUnits(OWNER_CREDITS), { note: "t3-spend owner welcome credit" });
      return { did, org_did: ORG_DID, funded_credits: OWNER_CREDITS, seq_no: seqNo };
    });
  }],

  ["GET", /^\/owner\/(did:t3n:[0-9a-f]{40})$/, async (_r, m) => {
    const did = m[1]!;
    const o = owners.get(did);
    if (!o) return { did, connected: false, grant: null, balance: null };
    return withOwner(did, async () => {
      const contract = await contractOf();
      const [doc, bal] = await Promise.all([o.t3n.getMemberDelegation(), o.t3n.getBalance()]);
      return { did, connected: true, address: o.address, grant: grantView(doc.grants, contract), balance: { available: bal.available, reserved: bal.reserved } };
    });
  }],

  ["POST", /^\/owner\/(did:t3n:[0-9a-f]{40})\/vault$/, async ({ body }, m) =>
    withOwner(m[1]!, async (o) => {
      const contract = await contractOf();
      return o.t3n.executeAndDecode({ contract_id: contract, contract_version: CONTRACT_VERSION, function_name: "store", input: body.record ?? {} });
    })],

  ["DELETE", /^\/owner\/(did:t3n:[0-9a-f]{40})\/vault$/, async (_r, m) =>
    withOwner(m[1]!, async (o) => {
      const contract = await contractOf();
      return o.t3n.executeAndDecode({ contract_id: contract, contract_version: CONTRACT_VERSION, function_name: "forget", input: {} });
    })],

  ["POST", /^\/owner\/(did:t3n:[0-9a-f]{40})\/grant$/, async ({ body }, m) =>
    withOwner(m[1]!, async (o) => {
      const contract = await contractOf();
      const fns = Array.isArray(body.functions) ? body.functions.map(String) : [...AGENT_FUNCTIONS];
      const bad = fns.filter((f) => !(AGENT_FUNCTIONS as readonly string[]).includes(f));
      if (bad.length) throw new HttpError(400, `unknown functions: ${bad.join(", ")}`);
      const hosts = Array.isArray(body.allowed_hosts) ? body.allowed_hosts.map((h) => String(h).toLowerCase()) : [];
      if (hosts.some((h) => !/^[a-z0-9.-]{1,253}$/.test(h))) throw new HttpError(400, "allowed_hosts must be bare hostnames");
      const grants = fanOutGrant<BoundGrant>({ grantee: AGENT_DID, contract_id: contract, scopes: [], ...(hosts.length ? { allowed_hosts: hosts } : {}) }, fns);
      // replace, not merge: a narrower grant must actually narrow
      await o.t3n.removeMemberDelegationGrants([{ grantee: AGENT_DID, contract_id: contract }]).catch(() => {});
      await o.t3n.updateMemberDelegation(grants);
      const doc = await o.t3n.getMemberDelegation();
      return { grant: grantView(doc.grants, contract) };
    })],

  ["POST", /^\/owner\/(did:t3n:[0-9a-f]{40})\/revoke$/, async (_r, m) =>
    withOwner(m[1]!, async (o) => {
      const contract = await contractOf();
      await o.t3n.removeMemberDelegationGrants([{ grantee: AGENT_DID, contract_id: contract }]);
      return { grant: null };
    })],

  ["POST", /^\/owner\/(did:t3n:[0-9a-f]{40})\/disconnect$/, async (_r, m) => {
    owners.delete(m[1]!);
    return { connected: false };
  }],

  // Agent calls: stateless, metered to the agent, authorised by the OWNER's grant
  // (the node refuses before the contract runs when the owner has not granted it).
  ["POST", /^\/agent\/(resolve-payee|fetch)$/, async ({ body }, m) => {
    const ownerDid = String(body.owner_did ?? "");
    if (!/^did:t3n:[0-9a-f]{40}$/.test(ownerDid)) throw new HttpError(400, "owner_did must be did:t3n:<40 hex>");
    const contract = await contractOf();
    const { owner_did: _o, ...input } = body;
    return invoke({
      baseUrl: getNodeUrl(),
      apiKey: AGENT_API_KEY,
      request: { contract_id: contract, contract_version: CONTRACT_VERSION, function_name: m[1]!, pii_did: ownerDid, input },
    });
  }],

  // Org activity report (tenant = org admin), filterable to one DID. Page on next_seq.
  ["GET", /^\/activity$/, async ({ query }) =>
    withTenant(async (s) => {
      const opts: GetActivityLogOptions = {};
      const did = query.get("did");
      if (did) opts.did = did;
      const before = Number(query.get("before_seq"));
      if (before) opts.before_seq = before;
      opts.limit = Math.min(Math.max(Number(query.get("limit")) || 100, 1), 1000);
      const fn = query.get("function");
      if (fn) opts.function = fn;
      const from = Number(query.get("from_ms"));
      if (from) opts.from_ms = from;
      opts.contract = s.contract; // only this product's contract, never the org's other calls
      return s.t3n.getActivityLog(opts);
    })],

  // The tenant's own ledger: funding transfers to owners/agent, contract charges.
  ["GET", /^\/usage$/, async ({ query }) =>
    withTenant(async (s) => {
      const after = Number(query.get("after_seq"));
      return s.t3n.getUsage({ limit: 200, ...(after ? { after_seq: after } : {}) });
    })],
];

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" });
    const url = new URL(req.url ?? "/", "http://sidecar");
    const method = req.method ?? "GET";
    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "DELETE") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length > 256 * 1024) return send(413, { error: "payload too large" });
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    }
    for (const [m, re, fn] of routes) {
      const match = m === method ? url.pathname.match(re) : null;
      if (match) return send(200, await fn({ method, path: url.pathname, query: url.searchParams, body }, match));
    }
    return send(404, { error: "not found" });
  } catch (e) {
    if (e instanceof HttpError) return send(e.status, { error: e.message, ...e.extra });
    const f = describeFailure(e);
    console.error(`[t3-sidecar] ${req.method} ${req.url} failed:`, f.message, f.reason ?? "", f.request_id ?? "");
    return send(502, { error: f.message, ...f });
  }
}

await clientParts(); // fail fast on a bad environment / unreachable node
createServer((req, res) => void handle(req, res)).listen(PORT, "127.0.0.1", () => {
  console.log(`[t3-sidecar] listening on 127.0.0.1:${PORT} (node ${getNodeUrl()})`);
});
