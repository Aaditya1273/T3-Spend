// End-to-end smoke test against the REAL testnet contract, as the tenant developer acting
// as an owner (your own DID, your own credits; no synthetic users):
//   store a payee  ->  grant the agent  ->  agent resolve-payee (yes + no)  ->  agent fetch
//   (no credential, public host)  ->  activity log shows the calls  ->  forget + revoke.
// Costs a handful of credits from the tenant balance. Run on demand, never on a schedule.
//
//   npm run smoke

import { fanOutGrant, getNodeUrl, invoke, type BoundGrant } from "@terminal3/t3n-sdk";
import { need } from "../src/env.ts";
import { AGENT_FUNCTIONS, CONTRACT_VERSION, printFailure, tenantSession } from "../src/session.ts";

const PAYEE = "0x000000000000000000000000000000000000dEaD";
const HOST = "api.github.com";

const step = (s: string) => console.log(`\n== ${s}`);
const show = (v: unknown) => console.log("  ", JSON.stringify(v));

try {
  const agentDid = need("AGENT_DID");
  const agentKey = need("AGENT_API_KEY");
  const s = await tenantSession();
  const call = (fn: string, input: unknown) =>
    s.t3n.executeAndDecode({ contract_id: s.contract, contract_version: CONTRACT_VERSION, function_name: fn, input });
  const asAgent = (fn: string, input: unknown) =>
    invoke({ baseUrl: getNodeUrl(), apiKey: agentKey, request: { contract_id: s.contract, contract_version: CONTRACT_VERSION, function_name: fn, pii_did: s.tenantDid, input } });

  step(`store a vault record as ${s.tenantDid}`);
  show(await call("store", { payees: { smoke: { address: PAYEE, max_per_tx: "1.25" } }, credentials: {} }));

  step(`grant ${agentDid} -> ${AGENT_FUNCTIONS.join(", ")} (egress ${HOST})`);
  await s.t3n.removeMemberDelegationGrants([{ grantee: agentDid, contract_id: s.contract }]).catch(() => {});
  await s.t3n.updateMemberDelegation(
    fanOutGrant<BoundGrant>({ grantee: agentDid, contract_id: s.contract, scopes: [], allowed_hosts: [HOST] }, [...AGENT_FUNCTIONS]),
  );
  show((await s.t3n.getMemberDelegation()).grants.filter((g) => g.grantee === agentDid));

  step("agent: resolve-payee smoke 1.00 (expect allowed + address)");
  const yes = (await asAgent("resolve-payee", { payee: "smoke", amount: "1.00" })) as { allowed: boolean; address?: string };
  show(yes);
  if (!yes.allowed || yes.address !== PAYEE.toLowerCase()) throw new Error("expected allowed with the stored address");

  step("agent: resolve-payee smoke 2.00 (expect refused over_payee_max)");
  const no = (await asAgent("resolve-payee", { payee: "smoke", amount: "2.00" })) as { allowed: boolean; reason?: string };
  show(no);
  if (no.allowed || no.reason !== "over_payee_max") throw new Error("expected over_payee_max");

  step(`agent: fetch https://${HOST}/zen (no credential stored for this host)`);
  const f = (await asAgent("fetch", { url: `https://${HOST}/zen` })) as { status: number; body: string };
  show({ status: f.status, body: f.body.slice(0, 80) });

  step("agent: fetch a host outside the grant (expect refusal)");
  try {
    show(await asAgent("fetch", { url: "https://example.com/" }));
    console.log("   (node allowed it: check allowed_hosts enforcement)");
  } catch (e) {
    show({ refused: (e as Error).message, reason: (e as { reason?: string }).reason, status: (e as { status?: number }).status });
  }

  step("activity log (this contract, this DID)");
  const log = await s.t3n.getActivityLog({ did: s.tenantDid, contract: s.contract, limit: 10 });
  for (const e of log.entries) console.log(`   #${e.seq_no} ${e.caller_type.padEnd(5)} ${e.function.padEnd(14)} ${e.outcome.padEnd(8)} ${JSON.stringify(e.custom ?? {})}`);

  step("cleanup: forget + revoke");
  show(await call("forget", {}));
  await s.t3n.removeMemberDelegationGrants([{ grantee: agentDid, contract_id: s.contract }]);
  console.log("\nsmoke OK");
} catch (e) {
  printFailure(e);
  process.exit(1);
}
