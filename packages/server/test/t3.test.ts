// The Terminal 3 lane, offline: a FAKE sidecar (the loopback contract of packages/t3)
// behind the REAL Hono app, store and MCP server. Covers the owner flow (connect ->
// enrol ONCE -> grant -> revoke), the tool list mirroring the grant, pay_payee driving
// the real spend pipeline from an enclave yes/no, private_fetch pass-through, the
// node's error words reaching the agent, the activity mirror and the traction export.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";
import { KeyedMutex, Store, issueRootCard, type Relayer, type RelayerTransaction, type EstimateResult } from "@t3spend/engine";
import { createApp } from "../src/app";
import type { AppDeps } from "../src/deps";
import { makeBridge, type ActivityEntry } from "../src/t3/bridge";
import { T3Store } from "../src/t3/store";
import { syncT3Usage } from "../src/t3/sync";

const user = privateKeyToAccount(generatePrivateKey());
const userId = user.address.toLowerCase();
const OWNER_DID = "did:t3n:" + "a".repeat(40);
const AGENT_DID = "did:t3n:" + "b".repeat(40);
const CONTRACT = "z:" + "c".repeat(40) + ":spend";
const PAYEE_ADDR = "0xAc36D18d2315c8c1F6e93B9074D3C25e2DC14127";
const ADMIN = "test-admin";
const TOKEN = "bridge-secret";

class FakeRelayer {
  sends: RelayerTransaction[][] = [];
  async getFeeData() {
    return { minFee: "0.01", rate: 1598, gasPrice: "1", expiry: 0, feeCollector: "0xE936e8FAf4A5655469182A49a505055B71C17604" as Address, targetAddress: "0x26a529124f0bbf9af9d8f9f84a43efe47cf1199a" as Address, context: "ctx" };
  }
  async estimate(): Promise<EstimateResult> {
    return { success: true, requiredPaymentAmount: "10000", context: "ctx-ok", error: null, raw: null };
  }
  async send(tx: RelayerTransaction[]) {
    this.sends.push(tx);
    return "0xreq";
  }
  async getStatus() {
    return { status: 200, txHash: "0xfaketx" as `0x${string}`, raw: null };
  }
  async waitForStatus() {
    return { status: 200, txHash: "0xfaketx" as `0x${string}`, raw: null, timedOut: false };
  }
}

/** The sidecar's loopback API, scripted. Records every call so tests can assert "once". */
class FakeSidecar {
  calls: Array<{ method: string; path: string; body: unknown }> = [];
  grant: { functions: string[]; allowed_hosts: string[]; window: null } | null = null;
  connected = false;
  resolve: { allowed: boolean; address?: string; reason?: string } = { allowed: true, address: PAYEE_ADDR };
  activity: ActivityEntry[] = [];
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ error: "unauthorized" }, { status: 401 });
      const body = req.method === "POST" || req.method === "DELETE" ? await req.json().catch(() => ({})) : {};
      this.calls.push({ method: req.method, path: url.pathname, body });
      const p = url.pathname;
      if (p === "/owner/connect/start") return Response.json({ session_id: "s1", message: `localhost wants you to sign in with your Ethereum account:\n${body.address}\n` });
      if (p === "/owner/connect/finish") {
        this.connected = true;
        return Response.json({ did: OWNER_DID, address: userId });
      }
      if (p === "/owner/enroll") return Response.json({ did: body.did, org_did: "did:t3n:org", funded_credits: 50, seq_no: 777 });
      if (p === `/owner/${OWNER_DID}`) return Response.json({ did: OWNER_DID, connected: this.connected, address: userId, grant: this.grant, balance: { available: 50_000_000, reserved: 0 } });
      if (p === `/owner/${OWNER_DID}/grant`) {
        this.grant = { functions: body.functions, allowed_hosts: body.allowed_hosts, window: null };
        return Response.json({ grant: this.grant });
      }
      if (p === `/owner/${OWNER_DID}/revoke`) {
        this.grant = null;
        return Response.json({ grant: null });
      }
      if (p === `/owner/${OWNER_DID}/vault`) return req.method === "DELETE" ? Response.json({ deleted: true }) : Response.json({ stored: true, payees: Object.keys(body.record?.payees ?? {}).length, credentials: 0 });
      if (p === "/agent/resolve-payee") {
        if (body.owner_did !== OWNER_DID) return Response.json({ error: "wrong owner" }, { status: 400 });
        return Response.json(this.resolve);
      }
      if (p === "/agent/fetch") {
        if (body.url.includes("denied.example")) {
          return Response.json({ error: "egress denied for host denied.example", reason: "egress_denied", request_id: "req-123", status: 403 }, { status: 502 });
        }
        return Response.json({ status: 200, body: `fetched ${body.url} as ${body.owner_did}` });
      }
      if (p === "/activity") {
        const before = Number(url.searchParams.get("before_seq")) || Infinity;
        const limit = Number(url.searchParams.get("limit")) || 100;
        const page = this.activity.filter((e) => e.seq_no <= before).sort((a, b) => b.seq_no - a.seq_no).slice(0, limit);
        const last = page.at(-1);
        return Response.json({ entries: page, next_seq: last && last.seq_no > 1 ? last.seq_no - 1 : null });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  count(path: string) {
    return this.calls.filter((c) => c.path === path).length;
  }
}

let server: ReturnType<typeof Bun.serve>;
let base: string;
let store: Store;
let t3: T3Store;
let sidecar: FakeSidecar;
let relayer: FakeRelayer;

beforeAll(() => {
  process.env.T3SPEND_MASTER_KEY = "f".repeat(64);
  process.env.T3SPEND_RPC_URL = "http://127.0.0.1:1";
  process.env.AGENT_DID = AGENT_DID;
  store = new Store(":memory:");
  t3 = new T3Store(store.db);
  sidecar = new FakeSidecar();
  relayer = new FakeRelayer();
  const deps: AppDeps = {
    spendMutex: new KeyedMutex(),
    store,
    relayer: relayer as unknown as Relayer,
    userSigner: user,
    adminToken: ADMIN,
    verifyPrivyToken: async (token) => (token.startsWith("pt-") ? { did: `did:privy:${token.slice(3)}` } : null),
    spendOverrides: { codeCheck: async () => true, confirmViaChain: false, feeJitter: (b) => b },
    bridge: makeBridge(sidecar.url, TOKEN),
    t3,
  };
  server = Bun.serve({ port: 0, fetch: createApp(deps).fetch });
  base = `http://localhost:${server.port}`;
  process.env.T3SPEND_PUBLIC_MCP_BASE = base;
  // the owner is onboarded through the Privy lane (did:privy:alice <-> this wallet)
  store.upsertUser({ id: userId, address: user.address, privyDid: "did:privy:alice" });
});

afterAll(() => {
  server.stop(true);
  sidecar.server.stop(true);
  delete process.env.T3SPEND_RPC_URL;
  delete process.env.AGENT_DID;
});

const ALICE = "pt-alice";
const req = (bearer: string, method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async <T>(r: Promise<Response>) => (await (await r).json()) as T;

async function mcp(secret: string): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/c/${secret}/mcp`)));
  return client;
}
const parse = (r: { content?: unknown }) => JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;

describe("owner lane: connect, enrol once, grant, revoke", () => {
  test("status before connecting: enabled, not connected, no DID", async () => {
    const s = await json<{ enabled: boolean; connected: boolean; did: string | null }>(req(ALICE, "GET", "/api/t3/status"));
    expect(s).toMatchObject({ enabled: true, connected: false, did: null });
  });

  test("connect start hands back the SIWE text for THIS wallet", async () => {
    const r = await json<{ session_id: string; message: string }>(req(ALICE, "POST", "/api/t3/connect/start", {}));
    expect(r.session_id).toBe("s1");
    expect(r.message).toContain(user.address); // the sidecar received the bound wallet, not a caller-chosen one
    expect(sidecar.calls.at(-1)?.body).toEqual({ address: user.address });
  });

  test("connect finish binds the DID, enrols (membership + welcome credit) exactly once", async () => {
    const sig = "0x" + "11".repeat(65);
    const s = await json<{ connected: boolean; did: string; enrolled: boolean; funded_credits: number }>(
      req(ALICE, "POST", "/api/t3/connect/finish", { session_id: "s1", signature: sig }),
    );
    expect(s).toMatchObject({ connected: true, did: OWNER_DID, enrolled: true, funded_credits: 50 });
    expect(sidecar.count("/owner/enroll")).toBe(1);
    expect(t3.getOwnerByUser(userId)?.funded_seq).toBe(777);

    // reconnecting later never funds again
    await req(ALICE, "POST", "/api/t3/connect/start", {});
    const again = await json<{ enrolled: boolean }>(req(ALICE, "POST", "/api/t3/connect/finish", { session_id: "s1", signature: sig }));
    expect(again.enrolled).toBe(true);
    expect(sidecar.count("/owner/enroll")).toBe(1);
  });

  test("another login cannot act on alice's identity; admin token has no owner", async () => {
    const r = await req("pt-bob", "GET", "/api/t3/status");
    expect(r.status).toBe(403); // bob is not onboarded
    const a = await req(ADMIN, "POST", "/api/t3/grant", { functions: ["fetch"], allowed_hosts: [] });
    expect(a.status).toBe(403);
  });

  test("vault store passes the record straight through (never persisted here)", async () => {
    const r = await json<{ stored: boolean; payees: number }>(
      req(ALICE, "POST", "/api/t3/vault", { record: { payees: { landlord: { address: PAYEE_ADDR, max_per_tx: "500" } }, credentials: {} } }),
    );
    expect(r).toEqual({ stored: true, payees: 1, credentials: 0 });
    expect(JSON.stringify(store.db.query("SELECT * FROM t3_owners").all())).not.toContain(PAYEE_ADDR);
  });

  test("grant caches the live grant; revoke clears it", async () => {
    const g = await json<{ grant: { functions: string[]; allowed_hosts: string[] } }>(
      req(ALICE, "POST", "/api/t3/grant", { functions: ["resolve-payee", "fetch", "bogus"], allowed_hosts: ["API.Example.com"] }),
    );
    expect(g.grant.functions).toEqual(["resolve-payee", "fetch"]);
    expect(g.grant.allowed_hosts).toEqual(["api.example.com"]);
    expect(t3.grantedFunctions(userId)).toEqual(new Set(["resolve-payee", "fetch"]));
    const empty = await req(ALICE, "POST", "/api/t3/grant", { functions: ["bogus"], allowed_hosts: [] });
    expect(empty.status).toBe(400);
    const r = await json<{ grant: null }>(req(ALICE, "POST", "/api/t3/revoke", {}));
    expect(r.grant).toBeNull();
    expect(t3.grantedFunctions(userId).size).toBe(0);
  });
});

describe("agent lane: the tool list mirrors the grant; the enclave's yes/no drives real spends", () => {
  let secret: string;
  beforeAll(async () => {
    const issued = await issueRootCard(
      { store, userSigner: user, revocationNonceOverride: 0n },
      { userId, name: "alice card", terms: { pay: { period: { amount: "100", seconds: 604800 } }, subcards: false } },
    );
    secret = issued.secret;
  });

  test("no grant: pay_payee / private_fetch are absent", async () => {
    const c = await mcp(secret);
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["card", "paid_fetch", "pay"]);
    await c.close();
  });

  test("granted: both tools appear and `card` reports the Terminal 3 binding", async () => {
    await req(ALICE, "POST", "/api/t3/grant", { functions: ["resolve-payee", "fetch"], allowed_hosts: ["api.example.com"] });
    const c = await mcp(secret);
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["card", "paid_fetch", "pay", "pay_payee", "private_fetch"]);
    const card = parse(await c.callTool({ name: "card", arguments: {} }));
    expect(card.terminal3).toMatchObject({ owner_did: OWNER_DID, tools: ["pay_payee", "private_fetch"] });
    await c.close();
  });

  test("pay_payee: enclave yes -> address to the server only -> real spend pipeline; agent never sees the address", async () => {
    const c = await mcp(secret);
    const r = parse(await c.callTool({ name: "pay_payee", arguments: { payee: "landlord", amount: "12.50", memo: "rent" } }));
    expect(r.status).toBe("confirmed");
    expect(r.amount).toBe("12.5");
    expect(sidecar.calls.at(-1)?.path === "/agent/resolve-payee" || sidecar.calls.some((x) => x.path === "/agent/resolve-payee")).toBe(true);
    const resolveCall = sidecar.calls.findLast((x) => x.path === "/agent/resolve-payee");
    expect(resolveCall?.body).toEqual({ owner_did: OWNER_DID, payee: "landlord", amount: "12.50" });
    expect(relayer.sends.length).toBe(1);
    // the receipt carries the payment facts, not the enclave's address
    expect(JSON.stringify(r)).not.toContain(PAYEE_ADDR.toLowerCase().slice(2, 20));
    const charge = store.listCharges(store.listCards(userId)[0]!.id, 1)[0]!;
    expect(charge.to_addr?.toLowerCase()).toBe(PAYEE_ADDR.toLowerCase());
    await c.close();
  });

  test("pay_payee: enclave no -> typed refusal, no spend", async () => {
    sidecar.resolve = { allowed: false, reason: "over_payee_max" };
    const c = await mcp(secret);
    const res = await c.callTool({ name: "pay_payee", arguments: { payee: "landlord", amount: "900" } });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ status: "refused", code: "payee_not_allowed", detail: { reason: "over_payee_max" } });
    expect(relayer.sends.length).toBe(1);
    sidecar.resolve = { allowed: true, address: PAYEE_ADDR };
    await c.close();
  });

  test("private_fetch passes through; the node's reason + request_id reach the agent on failure", async () => {
    const c = await mcp(secret);
    const ok = parse(await c.callTool({ name: "private_fetch", arguments: { url: "https://api.example.com/v1/me" } }));
    expect(ok).toEqual({ status: 200, body: `fetched https://api.example.com/v1/me as ${OWNER_DID}` });
    const bad = await c.callTool({ name: "private_fetch", arguments: { url: "https://denied.example/x" } });
    expect(bad.isError).toBe(true);
    expect(parse(bad)).toMatchObject({ status: "error", reason: "egress_denied", request_id: "req-123" });
    await c.close();
  });

  test("revoke hides the tools again on the next connection", async () => {
    await req(ALICE, "POST", "/api/t3/revoke", {});
    const c = await mcp(secret);
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(["card", "paid_fetch", "pay"]);
    await c.close();
  });
});

describe("traction: mirror of the activity log, real rows only", () => {
  const entry = (seq_no: number, fn: string, outcome = "success", caller_type = "agent"): ActivityEntry => ({
    seq_no,
    hash: "h",
    timestamp_ms: 1_765_000_000_000 + seq_no * 1000,
    caller_type,
    actor: caller_type === "agent" ? AGENT_DID : OWNER_DID,
    on_behalf_of: OWNER_DID,
    org: "did:t3n:org",
    contract: CONTRACT,
    function: fn,
    outcome,
    custom: { spend_op: fn === "resolve-payee" ? "resolve" : fn },
  } as ActivityEntry);

  test("sync pages newest-first and stops at rows it already holds", async () => {
    sidecar.activity = [entry(1, "store", "success", "human"), entry(2, "resolve-payee"), entry(3, "fetch"), entry(4, "resolve-payee", "denied")];
    const bridge = makeBridge(sidecar.url, TOKEN);
    expect((await syncT3Usage(bridge, t3, 2)).added).toBe(4);
    sidecar.activity.push(entry(5, "fetch"));
    const before = sidecar.count("/activity");
    expect((await syncT3Usage(bridge, t3, 2)).added).toBe(1);
    expect(sidecar.count("/activity") - before).toBe(1); // one page was enough
    expect(t3.maxUsageSeq()).toBe(5);
  });

  test("demo rows never count; export is admin-only, JSON and CSV", async () => {
    t3.upsertUsage([{ ...entry(999, "resolve-payee"), on_behalf_of: "did:t3n:" + "d".repeat(40) }], 1);
    expect((await req(ALICE, "GET", "/api/t3/traction")).status).toBe(403);
    const j = await json<{ summary: Record<string, number>; per_did: Array<{ did: string; calls: number }> }>(req(ADMIN, "GET", "/api/t3/traction"));
    expect(j.summary.total_calls).toBe(5);
    expect(j.summary.unique_dids_with_activity).toBe(1);
    expect(j.summary.unique_dids_with_agent_success).toBe(1);
    expect(j.summary.credits_moved_to_owners).toBe(50);
    expect(j.per_did.find((d) => d.did.includes("dddd"))).toBeUndefined();
    const csv = await (await req(ADMIN, "GET", "/api/t3/traction?format=csv")).text();
    expect(csv.split("\n")[0]).toBe("did,calls,agent_calls,success,denied,functions,funded_credits,enrolled_at,first_call,last_call");
    expect(csv).toContain(OWNER_DID);
    expect(csv).not.toContain("dddd");
    expect(t3.deleteDemoUsage()).toBe(1);
  });
});
