// Typed client for the T3 sidecar (packages/t3): the Bun server never imports the T3N
// SDK (its WASM shim crashes under Bun); every T3N call crosses this loopback bridge.
// Failures carry what the node said (reason, request_id) so the UI can show it verbatim.

export class BridgeError extends Error {
  status: number;
  code?: string;
  reason?: string;
  request_id?: string;
  docs?: string;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.error ?? body.message ?? `sidecar http ${status}`));
    this.name = "BridgeError";
    this.status = status;
    if (typeof body.code === "string") this.code = body.code;
    if (typeof body.reason === "string") this.reason = body.reason;
    if (typeof body.request_id === "string") this.request_id = body.request_id;
    if (typeof body.docs === "string") this.docs = body.docs;
  }
  toJSON() {
    return {
      status: "error",
      message: this.message,
      ...(this.code ? { code: this.code } : {}),
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.request_id ? { request_id: this.request_id } : {}),
      ...(this.docs ? { docs: this.docs } : {}),
    };
  }
}

export type GrantView = { functions: string[]; allowed_hosts: string[]; window: unknown } | null;
export type Balance = { available: number; reserved: number };
export type OwnerView = { did: string; connected: boolean; address?: string; grant: GrantView; balance: Balance | null };
export type SidecarStatus = {
  node: string;
  tenant_did: string;
  org_did: string;
  agent_did: string;
  contract: string;
  contract_id: number | null;
  contract_version: string;
  balance: Balance;
  owners_connected: number;
};
export type ActivityEntry = {
  seq_no: number;
  timestamp_ms: number;
  caller_type: string;
  actor: string;
  on_behalf_of: string;
  org: string;
  contract: string;
  function: string;
  outcome: string;
  custom?: Record<string, string>;
};
export type ActivityPage = { entries: ActivityEntry[]; next_seq: number | null };
export type UsageEntry = {
  seq_no: number;
  kind: string;
  amount: number;
  timestamp_ms: number;
  direction: "in" | "out";
  counterparty?: string | null;
  reason?: Record<string, unknown> | null;
  note?: string | null;
};
export type UsagePage = { balance: Balance; entries: UsageEntry[]; next_cursor?: number | null };
export type FetchArgs = { url: string; method?: string; headers?: Record<string, string>; body?: string };

export function makeBridge(baseUrl: string, token: string) {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw new BridgeError(503, { error: `T3 sidecar unreachable at ${baseUrl}: ${e instanceof Error ? e.message : String(e)}` });
    }
    const json = (await res.json().catch(() => ({ error: `sidecar returned a non-JSON ${res.status}` }))) as Record<string, unknown>;
    if (!res.ok) throw new BridgeError(res.status, json);
    return json as T;
  };
  const q = (params: Record<string, string | number | undefined>) => {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") s.set(k, String(v));
    const str = s.toString();
    return str ? `?${str}` : "";
  };
  return {
    status: () => call<SidecarStatus>("GET", "/status"),
    connectStart: (address: string) => call<{ session_id: string; message: string }>("POST", "/owner/connect/start", { address }),
    connectFinish: (session_id: string, signature: string) =>
      call<{ did: string; address: string }>("POST", "/owner/connect/finish", { session_id, signature }),
    enroll: (did: string) => call<{ did: string; org_did: string; funded_credits: number; seq_no: number }>("POST", "/owner/enroll", { did }),
    owner: (did: string) => call<OwnerView>("GET", `/owner/${did}`),
    storeVault: (did: string, record: unknown) =>
      call<{ stored: boolean; payees: number; credentials: number }>("POST", `/owner/${did}/vault`, { record }),
    forgetVault: (did: string) => call<{ deleted: boolean }>("DELETE", `/owner/${did}/vault`),
    grant: (did: string, functions: string[], allowed_hosts: string[]) =>
      call<{ grant: GrantView }>("POST", `/owner/${did}/grant`, { functions, allowed_hosts }),
    revoke: (did: string) => call<{ grant: null }>("POST", `/owner/${did}/revoke`),
    disconnect: (did: string) => call<{ connected: false }>("POST", `/owner/${did}/disconnect`),
    resolvePayee: (owner_did: string, payee: string, amount: string) =>
      call<{ allowed: boolean; address?: string; reason?: string }>("POST", "/agent/resolve-payee", { owner_did, payee, amount }),
    fetch: (owner_did: string, args: FetchArgs) => call<{ status: number; body: string }>("POST", "/agent/fetch", { owner_did, ...args }),
    activity: (params: { did?: string; before_seq?: number; limit?: number; function?: string; from_ms?: number }) =>
      call<ActivityPage>("GET", `/activity${q(params)}`),
    usage: (after_seq?: number) => call<UsagePage>("GET", `/usage${q({ after_seq })}`),
  };
}

export type Bridge = ReturnType<typeof makeBridge>;

/** null = T3 lane disabled (no T3_BRIDGE_TOKEN); the rest of the server runs unchanged. */
export function bridgeFromEnv(): Bridge | null {
  const token = process.env.T3_BRIDGE_TOKEN?.trim();
  if (!token) return null;
  return makeBridge((process.env.T3_BRIDGE_URL?.trim() || "http://127.0.0.1:4072").replace(/\/$/, ""), token);
}
