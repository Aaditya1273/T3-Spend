# PLAN.md — T3 Spend × Terminal 3 ADK integration

## Assumption (product)

T3 Spend is an MCP server that gives AI agents scoped, revocable USDC spending cards on
Base. A card owner signs in to a Next.js dashboard (Privy embedded wallet), issues a card
with policy terms (budget per period, per-tx cap, expiry, merchant/contract allowlists),
and hands the card's MCP URL to an agent. The agent can then `pay`, `paid_fetch` (x402),
`execute` scoped contract calls, and mint narrower sub-cards. Stack: Bun + Hono server,
pure-TS policy engine (MetaMask delegation framework, ERC-7710, EIP-7702, 1Shot relayer),
Next.js 16 dashboard, SQLite.

Users: (a) card owners (humans with a wallet) and (b) the agents acting under their cards.

## Current state (recon, 2026-12-11)

The repo is a rebrand of `s0nderlabs/remit` with a bolted-on "Lane D" that accepts
`did:t3n` headers. `@terminal3/t3n-sdk@3.11` is installed but only used for
`eth_get_address` and `verifyTdxQuote`; there is **no** T3 connection, no vault, no member
delegation, no activity log. Lane D as written is unsafe: any self-signed message
authenticates any unbound DID and can mint a card from the server's dev wallet
(`server/src/mcp/t3n-auth.ts:275`, `mcp/server.ts:173`). It will be removed, not patched.

Documented features that do not exist in code: Stripe/Visa fiat rail, `fiat_pay`,
`card_credentials`, `/shop` demo merchant. Chain constant is Base Sepolia (84532) while
docs say mainnet.

### Features that exist and work

| Area | Where |
|---|---|
| Caveat compiler (terms → on-chain enforcers) | `packages/engine/src/compiler.ts` |
| Issuance (server-signed + client-signed prepare/finalize) | `engine/src/issuance.ts`, `server/src/api/routes.ts` |
| Spend pipeline, refusals, chain-log confirmation, reconcile sweep | `engine/src/spend.ts` |
| Freeze / revoke / nuke / rotate | `engine/src/ops.ts` |
| x402 payer + facilitator | `engine/src/x402.ts` |
| MCP tool surface (Lane A/B/C) | `server/src/mcp/*` |
| OAuth 2.1 AS for MCP clients | `server/src/oauth/*` |
| Venice NL → terms draft | `server/src/venice/*` |
| Dashboard (Privy login, composer, card tree, activity feed) | `packages/dashboard` |

## Sensitive data flows today

| Data | Where it lives | Who sees it | Risk |
|---|---|---|---|
| Owner identity: Privy DID + embedded wallet address | `users` table (plaintext) | server, dashboard | identity linkage |
| Owner EIP-7702 authorization signature | `users.auth7702_json` plaintext | server, relayer | replayable until code lands |
| Agent private keys (K_agent) | `cards.k_agent_enc`, AES-GCM under `T3SPEND_MASTER_KEY` | server only | master-key compromise = every card |
| Card bearer secrets | `cards.secret_hash` + `secret_enc` | server, owner (re-view), agent | URL credential leaks |
| Payment recipients (addresses the owner pastes into agent prompts) | agent prompt + `charges.to_addr` | **the LLM**, server, owner | address book leaks through chat logs |
| Third-party API credentials the owner would like the agent to use | nowhere today (owner must paste them into the prompt) | **the LLM** | the single worst leak path |
| Payment history (amount, memo, tx) | `charges` table plaintext | server, owner, agent (`card` tool) | spending profile |
| OAuth tokens | `oauth_tokens` (sha-256 only) | server | low |
| Third-party API keys (Venice, Basescan) | server env | server | standard |
| Visa PAN/CVC (`FiatCard` type) | dead code, never populated | — | remove |

## What moves into the T3 private vault (decided)

The vault holds, per owner, keyed by the owner's own DID inside the enclave:

1. **Payee book**: `name → { address, max_per_tx }`. The agent pays by *name*
   (`pay_payee("landlord", "5")`); the TEE contract answers yes/no against the per-payee cap
   and returns the address only to the T3 Spend server, which builds the on-chain transfer.
   The LLM never holds an address.
2. **Per-host credentials**: `host → { header, value }` (e.g. an API key for a data
   provider). The agent calls `private_fetch(url)`; the TEE contract injects the credential
   into the outbound request inside the enclave. Egress is allowed only to hosts the owner
   listed in their member-delegation grant (`allowed_hosts`). The LLM, the server and the
   logs never hold the credential.

Stays outside the vault, documented as a known limit: K_agent keys and the 7702 auth.
They feed the server's own viem signing path, not an outbound HTTP call, so placeholders
cannot substitute them. They remain AES-GCM encrypted at rest.

## Architecture (decided after Phase 1 + SDK/runtime probes)

```
browser (Next.js, Privy wallet) ── Privy token ──▶ Bun server (Hono, engine, SQLite)
        │ signs SIWE challenge                           │ loopback HTTP + T3_BRIDGE_TOKEN
        ▼                                                ▼
   /api/t3/* routes  ◀──────────────────────────  packages/t3 (Node sidecar)
                                                   ├─ tenant session  (T3N_API_KEY): register contract, maps,
                                                   │                   addOrganisationMember, fundAgent,
                                                   │                   getActivityLog (org admin), usage report
                                                   ├─ agent invoke   (AGENT_API_KEY, stateless, pii_did=owner)
                                                   └─ user sessions  (per owner; EthSign relayed to Privy)
                                                            ▼
                                                   T3N testnet node ── z:<tid>:spend (Rust/WASM TEE contract)
```

**Why a Node sidecar.** Probed 2026-12-11: `@terminal3/t3n-sdk@5.47` loads and resolves
the trust anchor under Node in 36 ms; under Bun the WASI shim throws
`process.binding("tcp_wrap") is not implemented` from a worker thread (the exact crash the
original authors papered over with a global `uncaughtException` swallow). The engine needs
`bun:sqlite`, so the two runtimes stay split: all T3 calls live in `packages/t3`.

**Identity.** Each card owner gets their *own* T3N DID, bound to the Privy embedded wallet
they already have. The sidecar opens a `T3nClient` for the owner with an `EthSign`
handler that builds the SIWE message (`<domain> wants you to sign in… Nonce: 0x<32-byte
challenge>`), hands it to the browser, and the Privy wallet `personal_sign`s it. Probed:
the SDK's own handler signs exactly this text and the reply is `{message, signature}`.
No second login, no second email, no key for the user to manage.

**Credits for owners.** New DIDs start at zero and owner calls (grant, store) are metered.
The sidecar, as org admin, runs `addOrganisationMember(ORG_DID, ownerDid)` then
`fundAgent(ownerDid, toBaseUnits(n))` from the tenant balance (a human member of an org
you admin is a valid recipient per the SDK docs). Funding is real tenant credit moving to
a real user; no synthetic traffic.

**Agent.** One org-owned agent (`AGENT_DID`/`AGENT_API_KEY`, created once, funded from the
tenant balance). It calls the contract with `invoke({ apiKey, request: { pii_did: ownerDid } })`.
The node refuses the call before the contract runs unless that owner granted that
function. `on_behalf_of` in the activity log is the owner's DID.

**Consent (Member Delegation).** Dashboard "Terminal 3" panel: connect identity → choose
which functions (`resolve-payee`, `fetch`) and which hosts the agent may reach → the
owner's session writes `updateMemberDelegation(fanOutGrant({grantee: AGENT_DID, contract_id,
scopes: [], allowed_hosts, window}, fns))`. Revoke = `removeMemberDelegationGrants`.
Status = `getMemberDelegation()`.

**TEE contract `z:<tid>:spend`** (Rust, `tenant-http-placeholders` world; needed because
outbound HTTP must leave from inside the enclave):

| Function | Caller | Does |
|---|---|---|
| `store` | owner only (refuses delegated) | validate + save the vault record under `hex(calling_user_did)` |
| `forget` | owner only | delete it |
| `resolve-payee` | agent (granted) | `{payee, amount}` → `{allowed, address?, reason?}`; yes/no against `max_per_tx`; labels `spend_op=resolve, allowed` |
| `fetch` | agent (granted) | `{url, method?, body?}` → injects the stored credential for the URL's host, calls `http` (or `http-with-placeholders` when the body carries `{{profile.*}}` markers), returns `{status, body}` truncated; never echoes the credential; labels `spend_op=fetch, host` |

**Server (Bun).** Remove Lane D (`t3n-auth.ts`, virtual card, `issue_card`, `attest_charge`,
the `t3n` headers path) and the stale `@terminal3/t3n-sdk@3.11` dependency. Add
`server/src/t3/bridge.ts` (typed client for the sidecar) and routes under `/api/t3/*`.
Add MCP tools `pay_payee` and `private_fetch`, registered only on cards whose owner has a
live delegation (the tool list stays the capability surface). `pay_payee` = resolve in
TEE → existing `spend()` pipeline with the resolved address.

**Activity page.** `/activity` in the dashboard, backed by `client.getActivityLog()` from
the tenant (org-admin) session filtered by `did = ownerDid`, paged on `next_seq` until null.

**Traction (real only).** SQLite table `t3_usage(seq, user_did, agent_did, function,
outcome, at, demo)` mirrored from the activity log, plus the tenant's `getUsage()` charge
rows and `getOrgUsageReport()`. Admin page `/admin/traction` (admin token) shows unique
owner DIDs with ≥1 successful delegated call, calls per DID, credits moved per DID
(`fundAgent` ledger notes), with CSV/JSON export. `demo=1` rows come only from
`DEMO_MODE=1` seeding and are excluded from every export.

## Phases

- [x] 0 Recon (this file)
- [x] 1 Learn T3 from docs; install ADK skill at `.claude/skills/t3n-adk-quickstart/SKILL.md`
- [x] 2 Plain-Node testnet connection prints tenant DID (`packages/t3/scripts/connect.ts`, 2026-12-11)
- [x] 3 Integration: `contracts/spend` (Rust, 7 unit tests, 216 KB WASM, registered as id 1275),
      `packages/t3` sidecar + idempotent setup, `/api/t3/*`, `pay_payee` + `private_fetch`,
      `/terminal3` UI, Lane D + fiat/shop mocks removed
- [x] 4 Traction: `t3_usage` mirror (`t3/sync.ts`), `/api/t3/traction` JSON/CSV, `/admin/traction`
- [x] 5 Tests (`server/test/t3.test.ts` with a fake sidecar; `packages/t3/test`), README, DEMO_SCRIPT.md,
      LAUNCH.md. Demo mode: `demo=1` rows exist only as a tag + exclusion rule; no seeder ships
      (nothing to label as fake). Deploy + video are manual (LAUNCH.md).
- [x] 6 Fresh clone (2026-12-11): install, cargo test/build, typecheck, sidecar + server + engine tests,
      dashboard build all pass (same 6+9 pre-existing RPC-dependent failures as before this work);
      git history scan: no keys, `.env` never committed. Real-contract smoke (`npm run smoke`) passed.

## Setup record (2026-12-11, testnet)

Tenant `did:t3n:58f0bfadcc58d898ead75056ffb53d29e76971f3` · org `did:t3n:78a3926a13bf17dfb257ad17c86468f1d1d859dd`
· agent `did:t3n:c9762576f41d830a4361a5f14a5b85c8e3b61121` (funded 500) · contract
`z:58f0bfadcc58d898ead75056ffb53d29e76971f3:spend@0.1.0` id **1275** · map `spend-vault` (contract 1275 only).
Setup rerun confirmed "(reused)" for all four; nothing was created twice.
