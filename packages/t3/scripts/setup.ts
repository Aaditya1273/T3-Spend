// One-time T3N setup for T3 Spend. Idempotent and REUSE-FIRST: every id is read from
// .env before anything is created, and written there the moment it exists. Running
// it again creates nothing new. Keys are written to .env and never printed.
//
//   npm run setup                  org (once) · agent (once, funded once) · contract · vault map
//   npm run setup -- status        what exists, balances, nothing changes
//   npm run setup -- fund-agent 500   explicit manual top-up from the tenant balance

import { existsSync, readFileSync } from "node:fs";
import { getContractVersion, getNodeUrl, toBaseUnits, formatTokens } from "@terminal3/t3n-sdk";
import { optional, need, setEnvVar } from "../src/env.ts";
import { CONTRACT_VERSION, CONTRACT_TAIL, VAULT_MAP_TAIL, tenantSession, printFailure, type TenantSession } from "../src/session.ts";

const WASM = new URL("../../../contracts/spend/target/wasm32-wasip2/release/z_spend.wasm", import.meta.url);
const ORG_NAME = "T3 Spend";
const AGENT_NAME = "t3-spend-agent";
/** Initial agent credit, moved ONCE at creation from the tenant balance. */
const AGENT_INITIAL_CREDITS = Number(optional("T3_AGENT_INITIAL_CREDITS") ?? 500);

async function ensureOrg(s: TenantSession): Promise<string> {
  const existing = optional("ORG_DID");
  if (existing) {
    console.log(`org:          ${existing} (reused)`);
    return existing;
  }
  const did = (await s.t3n.createOrganisation(ORG_NAME)).value;
  setEnvVar("ORG_DID", did);
  console.log(`org:          ${did} (created, saved to .env)`);
  return did;
}

async function ensureAgent(s: TenantSession, orgDid: string): Promise<string> {
  const existing = optional("AGENT_DID");
  if (existing) {
    if (!optional("AGENT_API_KEY")) {
      console.warn("agent:        AGENT_DID is set but AGENT_API_KEY is empty. The key is shown once at creation; rotate it with the T3N SDK (rotateAgentKey) and paste it into .env.");
    }
    console.log(`agent:        ${existing} (reused)`);
    return existing;
  }
  const a = await s.t3n.createAgent(orgDid, AGENT_NAME);
  const did = a.agentDid.value;
  // the API key exists exactly once, here: straight into .env, never to stdout
  setEnvVar("AGENT_API_KEY", a.apiKey);
  setEnvVar("AGENT_DID", did);
  console.log(`agent:        ${did} (created, key saved to .env)`);
  const { seqNo } = await s.t3n.fundAgent(did, toBaseUnits(AGENT_INITIAL_CREDITS), { note: "t3-spend agent initial funding" });
  console.log(`agent funded: ${AGENT_INITIAL_CREDITS} credits (ledger seq ${seqNo})`);
  return did;
}

async function ensureContract(s: TenantSession): Promise<number> {
  const deployed = await getContractVersion(getNodeUrl(), s.contract).catch(() => null);
  if (deployed === CONTRACT_VERSION) {
    const id = Number(optional("CONTRACT_ID"));
    if (!id) {
      throw new Error(
        `${s.contract} ${CONTRACT_VERSION} is already registered but CONTRACT_ID is empty in .env. ` +
          "T3N has no call that returns an existing contract's id: add the id printed at first registration and rerun.",
      );
    }
    console.log(`contract:     ${s.contract}@${CONTRACT_VERSION} id ${id} (reused)`);
    return id;
  }
  if (!existsSync(WASM)) {
    throw new Error("contract WASM missing. Build it first: cd contracts/spend && cargo build --release");
  }
  const r = await s.tenant.contracts.register({ tail: CONTRACT_TAIL, version: CONTRACT_VERSION, wasm: readFileSync(WASM) });
  setEnvVar("CONTRACT_ID", String(r.contract_id));
  console.log(`contract:     ${r.name}@${CONTRACT_VERSION} id ${r.contract_id} (registered${deployed ? `, was ${deployed}` : ""}, saved to .env)`);
  return r.contract_id;
}

async function ensureMap(s: TenantSession, contractId: number): Promise<void> {
  const acl = { readers: { only: [contractId] }, writers: { only: [contractId] } };
  try {
    await s.tenant.maps.create({ tail: VAULT_MAP_TAIL, visibility: "private", ...acl });
    console.log(`map:          ${s.tenant.canonicalName(VAULT_MAP_TAIL)} created (read/write: contract ${contractId} only)`);
  } catch (err) {
    if (!/already.?exists/i.test(String((err as Error).message))) throw err;
    await s.tenant.maps.update(VAULT_MAP_TAIL, acl);
    console.log(`map:          ${s.tenant.canonicalName(VAULT_MAP_TAIL)} exists (ACL refreshed: contract ${contractId} only)`);
  }
}

async function status(s: TenantSession): Promise<void> {
  const bal = await s.t3n.getBalance();
  console.log(`node:         ${getNodeUrl()}`);
  console.log(`tenant:       ${s.tenantDid}`);
  console.log(`balance:      ${formatTokens(bal.available)} credits available, ${formatTokens(bal.reserved)} reserved`);
  for (const n of ["ORG_DID", "AGENT_DID", "CONTRACT_ID"]) console.log(`${n.padEnd(13)} ${optional(n) ?? "(unset)"}`);
  console.log(`AGENT_API_KEY ${optional("AGENT_API_KEY") ? "(set)" : "(unset)"}`);
  const deployed = await getContractVersion(getNodeUrl(), s.contract).catch(() => null);
  console.log(`contract:     ${s.contract} ${deployed ? `v${deployed} deployed` : "not registered"}`);
}

const [cmd = "setup", arg] = process.argv.slice(2);
try {
  const s = await tenantSession();
  switch (cmd) {
    case "setup": {
      const orgDid = await ensureOrg(s);
      await ensureAgent(s, orgDid);
      const id = await ensureContract(s);
      await ensureMap(s, id);
      await status(s);
      break;
    }
    case "status":
      await status(s);
      break;
    case "fund-agent": {
      const credits = Number(arg);
      if (!(credits > 0)) throw new Error("usage: fund-agent <credits>");
      const { seqNo } = await s.t3n.fundAgent(need("AGENT_DID"), toBaseUnits(credits), { note: "t3-spend agent top-up" });
      console.log(`funded ${credits} credits to the agent (ledger seq ${seqNo})`);
      break;
    }
    default:
      console.error("commands: setup | status | fund-agent <credits>");
      process.exit(2);
  }
} catch (e) {
  printFailure(e);
  process.exit(1);
}
