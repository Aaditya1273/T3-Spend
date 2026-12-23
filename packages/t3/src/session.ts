// The tenant session (T3N_API_KEY) and the contract constants every T3 call shares.
// Node only: the SDK's WASM shim does not run under Bun (see PLAN.md).

import {
  T3nClient,
  TenantClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  getNodeUrl,
} from "@terminal3/t3n-sdk";
import { need, optional } from "./env.ts";

export const CONTRACT_TAIL = "spend";
export const CONTRACT_VERSION = "0.1.0";
/** Functions an owner may grant the agent. `store`/`forget` are owner-only by contract. */
export const AGENT_FUNCTIONS = ["resolve-payee", "fetch"] as const;
export const VAULT_MAP_TAIL = "spend-vault";

export type Env = "testnet" | "production";
export const env = (): Env => (optional("T3N_ENVIRONMENT") === "production" ? "production" : "testnet");

export const contractName = (tenantDid: string) => `z:${tenantDid.replace(/^did:t3n:/, "")}:${CONTRACT_TAIL}`;

let wasm: Promise<Awaited<ReturnType<typeof loadWasmComponent>>> | undefined;
let anchor: Promise<Awaited<ReturnType<typeof resolveTrustAnchor>>> | undefined;

/** Shared, cached trust anchor + WASM: one fetch and one instantiation per process. */
export async function clientParts() {
  setEnvironment(env());
  wasm ??= loadWasmComponent();
  anchor ??= resolveTrustAnchor(env());
  return { wasmComponent: await wasm, trustAnchor: await anchor };
}

export type TenantSession = {
  t3n: T3nClient;
  tenant: TenantClient;
  tenantDid: string;
  contract: string;
};

/** Sign in as the tenant developer (the T3N_API_KEY holder). Creates nothing. */
export async function tenantSession(): Promise<TenantSession> {
  const key = need("T3N_API_KEY");
  const address = eth_get_address(key);
  const t3n = new T3nClient({ ...(await clientParts()), handlers: { EthSign: metamask_sign(address, undefined, key) } });
  await t3n.handshake();
  const tenantDid = (await t3n.authenticate(createEthAuthInput(address))).value;
  const tenant = new TenantClient({ t3n, baseUrl: getNodeUrl(), tenantDid });
  return { t3n, tenant, tenantDid, contract: contractName(tenantDid) };
}

export type T3Failure = { message: string; reason?: string; request_id?: string; status?: number; docs: string };

/** What the node said, never the credential. RpcError/InvokeError carry reason + requestId. */
export function describeFailure(e: unknown): T3Failure {
  const err = (e ?? {}) as { message?: string; reason?: string; requestId?: string; request_id?: string; status?: number };
  return {
    message: err.message ?? String(e),
    ...(err.reason ? { reason: err.reason } : {}),
    ...(err.requestId ?? err.request_id ? { request_id: err.requestId ?? err.request_id } : {}),
    ...(typeof err.status === "number" ? { status: err.status } : {}),
    docs: "https://docs.terminal3.io/developers/adk/tips/common-errors",
  };
}

export function printFailure(e: unknown): void {
  const f = describeFailure(e);
  console.error("T3N call failed:");
  console.error("  message:   ", f.message);
  if (f.reason) console.error("  reason:    ", f.reason);
  if (f.request_id) console.error("  request_id:", f.request_id);
  if (f.status) console.error("  status:    ", f.status);
  console.error("  docs:       ", f.docs);
}
