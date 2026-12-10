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
`did:t3n` headers. The `@terminal3/t3n-sdk` dependency is installed but only used for
`eth_get_address` and `verifyTdxQuote`; there is **no** T3 connection, no vault, no member
delegation, no activity log. Lane D as written is unsafe (any self-signed message
authenticates any unbound DID and can mint a card from the server's dev wallet).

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
| MCP tool surface (Lane A/B/C/D) | `server/src/mcp/*` |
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
| Payment history (recipient, amount, memo, tx) | `charges` table plaintext | server, owner, agent (`card` tool) | spending profile |
| OAuth tokens | `oauth_tokens` (sha-256 only) | server | low |
| `paid_fetch` target URLs | request only, not stored | server, seller | URL may embed credentials |
| Third-party API keys (Venice, Basescan) | server env | server | standard |
| Visa PAN/CVC (`FiatCard` type) | dead code, never populated | — | remove |

## What moves into the T3 private vault

Provisional until Phase 1 docs are read; refined below in "Decisions".

1. **Per-user secrets the agent needs but must never read**: HTTP credentials for paid /
   authenticated resources the agent fetches on the owner's behalf (`paid_fetch` today
   sends no auth header; owners cannot let an agent use a subscription API without pasting
   the key into the prompt). → vault + `{{placeholder}}` in outbound HTTP.
2. **Owner profile used in agent-facing outputs** (contact email, display name, billing
   reference): currently absent; if added for receipts/notifications it goes in the vault.
3. **Not moving**: K_agent keys and the 7702 auth. They are consumed by the server's own
   signing path (viem), not by outbound HTTP calls, so placeholders cannot substitute
   them. They stay AES-GCM encrypted; this is documented as a known limit.

## Decisions (filled in during Phase 1)

- Identity: each card owner gets their own T3 member DID (created via the org's member
  delegation flow) and delegates scoped authority to the T3 Spend public agent.
- Lane D is rebuilt on real T3 primitives: the server verifies agent sessions through
  the T3 connection, not a bare EIP-191 recovery against an unbound DID.
- TEE contract: decided after reading the contract docs. Likely NOT needed — spend/limit
  decisions already run against on-chain enforcers plus the server mirror.
- Activity page: backed by `client.getActivityLog()`, surfaced in the dashboard.
- Traction: a `t3_usage` table keyed by member DID counting credits per call, exported as
  CSV/JSON from an owner-visible admin page. Demo/seed data is tagged `demo=1` and
  excluded from exports.

## Phases

- [x] 0 Recon (this file)
- [ ] 1 Learn T3 from docs; install ADK skill
- [ ] 2 Plain-Node testnet connection script prints tenant DID
- [ ] 3 Integration: vault + placeholders, member delegation + consent/revoke UI,
      outbound HTTP with placeholders, activity page, remove mocks
- [ ] 4 Traction instrumentation + export
- [ ] 5 Tests, README, DEMO_SCRIPT.md, LAUNCH.md, demo mode
- [ ] 6 Fresh-clone verify + secret scan
