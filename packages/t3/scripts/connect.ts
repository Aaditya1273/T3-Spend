// Phase 2: prove an authenticated T3N testnet connection from a plain Node script.
// Prints the tenant DID, balance and organisations. Creates NOTHING.
//
//   npm run connect            (reads ../../.env; never prints the key)
//
// Node 22.6+ runs this .ts directly (type stripping); no bundler, no tsx.

import {
  T3nClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  getNodeUrl,
  formatTokens,
} from "@terminal3/t3n-sdk";

const env = (process.env.T3N_ENVIRONMENT?.trim() || "testnet") as "testnet" | "production";
const key = process.env.T3N_API_KEY?.trim();
if (!key) {
  console.error("T3N_API_KEY is not set. Put it in .env at the repo root (git-ignored); never paste it into a chat.");
  process.exit(2);
}

setEnvironment(env);
const wasmComponent = await loadWasmComponent();
const address = eth_get_address(key);
const t3n = new T3nClient({
  trustAnchor: await resolveTrustAnchor(env),
  wasmComponent,
  handlers: { EthSign: metamask_sign(address, undefined, key) },
});

try {
  await t3n.handshake();
  const did = await t3n.authenticate(createEthAuthInput(address));
  const tenantDid = did.value;
  console.log("node:        ", getNodeUrl());
  console.log("tenant DID:  ", tenantDid);
  const bal = await t3n.getBalance();
  console.log("balance:     ", formatTokens(bal.available), "credits available,", formatTokens(bal.reserved), "reserved");
  const orgs = (await t3n.myOrgs()).map((d) => d.value);
  console.log("organisations:", orgs.length ? orgs.join(", ") : "(none yet)");
  for (const [name, val] of [["ORG_DID", process.env.ORG_DID], ["AGENT_DID", process.env.AGENT_DID], ["CONTRACT_ID", process.env.CONTRACT_ID]] as const) {
    console.log(`${name.padEnd(13)}`, val?.trim() ? val.trim() : "(unset)");
  }
} catch (e) {
  // Report what the node said, never the credential. RpcError/InvokeError carry reason + requestId.
  const err = e as { message?: string; reason?: string; requestId?: string; request_id?: string; status?: number };
  console.error("T3N call failed:");
  console.error("  message:   ", err.message);
  if (err.reason) console.error("  reason:    ", err.reason);
  if (err.requestId ?? err.request_id) console.error("  request_id:", err.requestId ?? err.request_id);
  if (err.status) console.error("  status:    ", err.status);
  console.error("  docs:       https://docs.terminal3.io/developers/adk/tips/common-errors");
  process.exit(1);
}
