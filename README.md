# T3 Spend

**Spending cards for AI agents, with the owner's secrets kept in a Terminal 3 enclave.**

An agent gets a scoped, revocable USDC card over MCP (budget per period, per-payment cap, expiry, allowlists, sub-cards). What it never gets: your payee addresses or your API keys. Those live in a [Terminal 3](https://terminal3.io) TEE contract. The agent asks the enclave *may I pay "landlord" 500?* and gets yes or no; it calls APIs through the enclave with your credential injected and never sees it.

Built for the Terminal 3 Build+Scale Agent Micro Grant. Testnet (T3N testnet, Base Sepolia).

- **Judges' guide:** [JUDGES.md](JUDGES.md), every claim with its file and a verify command
- **Live dashboard:** _set after deploy (see LAUNCH.md)_
- **Live API / MCP:** _set after deploy_
- **Demo video:** _link after recording (DEMO_SCRIPT.md)_

## The problem

Agents that spend money need two things their operator should never paste into a chat window: *where the money goes* (addresses) and *what the agent is allowed to buy with* (API keys). Today both end up in the prompt, the agent's memory and the provider's logs. A card with a budget caps the damage; it does not stop the leak.

The leak is already measurable. GitGuardian's State of Secrets Sprawl 2026 counted 28.65 million new hardcoded secrets in public GitHub commits in 2025, with leaks of AI-service credentials up 81% year on year ([report](https://blog.gitguardian.com/the-state-of-secrets-sprawl-2026/)). Agent prompts and tool traces are the next place those keys land.

T3 Spend keeps the card and moves the secrets into hardware: the owner seals a payee book and per-host credentials inside a Terminal 3 contract and grants the agent two narrow functions. Every call is metered to the owner's own T3N DID and lands in the Terminal 3 activity log.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Owner's browser (Next.js)"]
    Privy["Privy embedded wallet"]
    UI["/terminal3: vault · consent · activity"]
  end
  subgraph Agent["Agent (any MCP client)"]
    Tools["pay · paid_fetch · execute\npay_payee · private_fetch"]
  end
  subgraph Server["Bun server (Hono)"]
    API["/api/t3/*"]
    MCP["/c/:secret/mcp"]
    Engine["@t3spend/engine\nERC-7710 cards, SQLite"]
    Mirror["t3_usage mirror\n/api/t3/traction"]
  end
  subgraph Sidecar["Node sidecar (packages/t3)"]
    Tenant["tenant session\nT3N_API_KEY"]
    AgentKey["agent invoke\nAGENT_API_KEY"]
    Owners["owner sessions\nSIWE relayed to wallet"]
  end
  subgraph T3N["Terminal 3 testnet node"]
    Contract["z:&lt;tid&gt;:spend (Rust/WASM TEE)\nstore · forget · resolve-payee · fetch"]
    Vault[("spend-vault map\nhex(owner DID) → record")]
    Log["activity log · member delegation · credits"]
  end
  Chain["Base Sepolia\n1Shot relayer · USDC"]

  Privy -- "personal_sign(SIWE)" --> UI
  UI -- Privy token --> API
  Tools -- "card secret" --> MCP
  API & MCP -- "loopback + T3_BRIDGE_TOKEN" --> Sidecar
  Owners -- "store / forget / grant / revoke" --> Contract
  AgentKey -- "invoke(pii_did = owner)" --> Contract
  Tenant -- "addOrganisationMember · fundAgent · getActivityLog" --> Log
  Contract --> Vault
  Contract -- "http / http-with-placeholders\n(grant allowed_hosts)" --> Internet[("third-party API")]
  MCP -- "spend(address from enclave)" --> Engine --> Chain
  Log --> Mirror
```

## Where Terminal 3 is used

| Piece | T3 ADK surface | File |
|---|---|---|
| Tenant sign-in, one-time setup (org, agent, contract registration, vault map) | `T3nClient` handshake/authenticate, `createOrganisation`, `createAgent`, `fundAgent`, `TenantClient.contracts.register`, `maps.create` | `packages/t3/scripts/setup.ts` |
| Owner identity bound to the Privy wallet | `EthSign` handler relaying the SIWE text to `personal_sign` | `packages/t3/src/siwe.ts`, `packages/dashboard/app/useRemit.ts` |
| Owner credits (metered calls) | `addOrganisationMember` + `fundAgent` once per new DID | `packages/t3/src/sidecar.ts` (`/owner/enroll`) |
| Vault writes | `executeAndDecode(store / forget)` on the owner's session | sidecar `/owner/:did/vault` |
| Consent | `updateMemberDelegation(fanOutGrant(...))`, `removeMemberDelegationGrants`, `getMemberDelegation` | sidecar `/owner/:did/grant`, `/revoke` |
| Agent calls | stateless `invoke({ apiKey, request: { pii_did: owner } })` | sidecar `/agent/resolve-payee`, `/agent/fetch`; MCP tools in `packages/server/src/mcp/server.ts` |
| TEE contract | `tenant-context`, `kv-store`, `http`, `http-with-placeholders`, `custom` labels | `contracts/spend/src/lib.rs` |
| Activity page + traction | `getActivityLog` (org admin, filtered by `did` / `contract`), mirrored to SQLite | sidecar `/activity`, `packages/server/src/t3/sync.ts`, `/api/t3/traction` |

The T3N SDK runs only in the Node sidecar: its WASM shim does not run under Bun, and the engine needs `bun:sqlite`. The Bun server never holds a T3N key or session.

## Run it from a fresh clone

Prereqs: Bun 1.x, Node 22+, Rust with `rustup target add wasm32-wasip2`, a Terminal 3 testnet key from <https://www.terminal3.io/claim-page>, a Privy app id.

```sh
git clone https://github.com/Aaditya1273/T3-Spend && cd T3-Spend
bun install
cp .env.example .env          # fill T3N_API_KEY, T3SPEND_MASTER_KEY, T3SPEND_ADMIN_TOKEN,
                              # T3SPEND_PRIVY_APP_ID, T3_BRIDGE_TOKEN (openssl rand -hex 24)

# build + register the TEE contract, create org/agent/vault map (ONCE; ids are written to .env)
(cd contracts/spend && cargo build --release)
(cd packages/t3 && npm run connect && npm run setup)

# three processes
bun run t3:sidecar            # Node, 127.0.0.1:4072
bun dev                       # Bun server, :4070
bun run dashboard             # Next.js, :4071
```

Golden path: sign in on `http://localhost:4071`, issue a card, open **/terminal3**, *Connect Terminal 3* (one silent wallet signature), seal a payee and a credential, *Grant*. Connect the card URL to an MCP client: `pay_payee` and `private_fetch` appear; `pay_payee("landlord","12.50")` pays the sealed address within the card's limits.

Checks: `bun run typecheck`, `bun test` (server + engine + sidecar + contract), `bun run build`.

`npm run setup` is idempotent: it reads `ORG_DID`, `AGENT_DID`, `CONTRACT_ID` from `.env` first and creates nothing that exists. Registering a new contract version bumps `CONTRACT_VERSION` in `packages/t3/src/session.ts` and the crate version.

## Environment

| Var | Where | Purpose |
|---|---|---|
| `T3N_API_KEY` | sidecar, setup | tenant developer key (never the server, never the browser) |
| `T3N_ENVIRONMENT` | sidecar, setup | `testnet` (default) or `production` |
| `ORG_DID`, `AGENT_DID`, `AGENT_API_KEY`, `CONTRACT_ID` | sidecar, setup | written once by setup, reused forever |
| `T3_BRIDGE_URL`, `T3_BRIDGE_TOKEN` | server, sidecar | loopback bridge; token unset = Terminal 3 lane disabled |
| `T3_SIWE_DOMAIN` | sidecar | domain line of the SIWE text owners sign |
| `T3_OWNER_CREDITS`, `T3_AGENT_INITIAL_CREDITS` | sidecar, setup | one-time credit per owner DID / agent at creation |
| `T3_USAGE_SYNC_INTERVAL_MS` | server | activity-log mirror cadence (0 = off) |
| `T3SPEND_MASTER_KEY`, `T3SPEND_ADMIN_TOKEN`, `T3SPEND_PRIVY_APP_ID` | server | card engine at rest, ops token, dashboard auth |
| `NEXT_PUBLIC_T3SPEND_API`, `NEXT_PUBLIC_PRIVY_APP_ID`, `NEXT_PUBLIC_PRIVY_CLIENT_ID` | dashboard | API origin and Privy public ids |

Full list with comments: `.env.example`.

## Traction, honestly

`/admin/traction` (admin token) and `GET /api/t3/traction?format=csv|json` report unique owner DIDs, calls per DID (agent vs owner, success vs denied) and credits moved per DID. Every row is copied from the Terminal 3 activity log; nothing is synthesised. Demo-mode rows are tagged `demo=1` and excluded from every number and export. There is no seeding of users, DIDs or traffic.

## What was built for this grant

Before (commit `3b6ae3c` and earlier): the card engine, MCP server, OAuth and dashboard, inherited from the `remit` codebase, plus an unsafe DID header lane. During the grant window (commits `142f62c` to `HEAD`, 11 to 24 Dec 2026): the Rust TEE contract, the Node sidecar and setup, the owner identity flow, `/api/t3/*`, the `pay_payee` and `private_fetch` tools, the `/terminal3` and `/admin/traction` pages, the tests in `packages/server/test/t3.test.ts` and `packages/t3/test`, and the removal of the old DID lane and the fictional fiat features. Full decision log: `PLAN.md`.

## Limits and known gaps

- **Testnet only.** T3N testnet, Base Sepolia (chain 84532). Contract addresses match Base mainnet, but nothing here has been run against production.
- **Agent signing keys stay on the server.** Each card's `K_agent` is AES-GCM encrypted under `T3SPEND_MASTER_KEY`, not in the vault: it feeds the server's viem signing path, not an outbound HTTP call, so placeholders cannot substitute it.
- **Owner sessions are in sidecar memory.** A sidecar restart closes them; the dashboard shows *Session closed* and one signature reconnects. Vault contents are unaffected (they live on the node).
- **The vault is write-only.** By design the contract exposes no read; the dashboard cannot show you what is sealed, only replace or forget it.
- **The grant is cached for the tool list.** The server mirrors the owner's grant to decide whether `pay_payee` / `private_fetch` appear; the node enforces the real grant on every call regardless of the cache.
- **Egress refusals arrive as a bare HTTP 400.** The stateless `invoke` drops the node's body by design, so a `private_fetch` to a host outside the grant reports `invoke request failed: server returned HTTP 400` rather than the node's reason. `private_fetch` adds `User-Agent: t3spend-vault/0.1` unless the agent sets one (GitHub and others refuse UA-less requests).
- **Pre-existing engine tests that hit a live RPC fail offline** (9 in engine, 6 in server); they failed identically before this work and are unrelated to Terminal 3.

## Repository map

```
contracts/spend/         Rust TEE contract z:<tid>:spend (cargo test · cargo build --release)
packages/t3/             Node sidecar + setup scripts (the only T3N SDK consumer)
packages/server/         Bun/Hono: MCP, dashboard API, OAuth, /api/t3/*, traction
packages/engine/         card engine: caveats, delegations, spend pipeline, SQLite
packages/dashboard/      Next.js: cards, /terminal3, /admin/traction, /docs
PLAN.md                  design decisions and phase log · DEMO_SCRIPT.md · LAUNCH.md
```
