# Launch checklist

Grant deadline: **24 Dec 2026, 10:59 UTC-5**. Scoring: 80% traction (credits consumed across unique user DIDs, with usage proof), 20% visibility. Every metric must come from real people; see "What we will not do".

## Before launch (manual, in order)

- [ ] **Deploy the server + sidecar** (Render Blueprint, `render.yaml`): set the secrets in the dashboard UI from your local `.env` (`T3N_API_KEY`, `AGENT_API_KEY`, `T3_BRIDGE_TOKEN`, `ORG_DID`, `AGENT_DID`, `CONTRACT_ID`, the three `T3SPEND_*` vars). Do **not** run `npm run setup` on the server; the ids already exist.
- [ ] Set `T3_SIWE_DOMAIN`, `T3SPEND_PUBLIC_MCP_BASE`, `T3SPEND_CORS_ORIGINS` to the real hosts.
- [ ] **Deploy the dashboard** (Netlify, base `packages/dashboard`): `NEXT_PUBLIC_T3SPEND_API=https://<server>/api`, `NEXT_PUBLIC_PRIVY_APP_ID`, `NEXT_PUBLIC_PRIVY_CLIENT_ID`. Add the dashboard origin to Privy's allowed origins.
- [ ] Smoke test on prod: sign in → issue card → /terminal3 connect → seal → grant → `pay_payee` from an MCP client → row visible in Activity and `/admin/traction`.
- [ ] Fill the live links at the top of `README.md`.
- [ ] Record the demo (`DEMO_SCRIPT.md`), upload unlisted, add the link to README.
- [ ] Check tenant credit: `cd packages/t3 && npm run setup -- status`. Each new owner costs `T3_OWNER_CREDITS` (50) plus their calls; top the agent up with `npm run setup -- fund-agent 500` when `/status` shows it low. Claim more testnet credit at <https://www.terminal3.io/claim-page> if needed.
- [ ] Repo public; `git log -p | grep -iE 'T3N_API_KEY=0x|AGENT_API_KEY=[^ ]'` returns nothing (also run the Phase 6 secret scan).

## Day 1 · X post (tag @terminal3io)

> Agents that spend money need two secrets nobody should paste in a chat: where the money goes, and the API keys they pay with.
>
> T3 Spend gives an agent a USDC spending card over MCP, and keeps the payee book + API keys inside a @terminal3io enclave. The agent asks "may I pay landlord 500?" and gets yes/no. It fetches APIs with your key injected in the TEE and never sees it.
>
> Open source, built on the Terminal 3 Agent Developer Kit. Try it in 2 minutes (testnet, free credits on first connect): <live link>
>
> Repo: <repo link> · Demo: <video link>

Follow-up thread (3 posts): the architecture diagram from README, a screenshot of the Activity panel with `allowed=false reason=over_payee_max`, the one-line MCP install.

## Day 1 · Telegram announcement (Terminal 3 community + agent/MCP groups you are already in)

> T3 Spend is live on T3N testnet. It is a spending card for AI agents where the owner's payee addresses and API keys live in a Terminal 3 TEE contract (z:…:spend) and the agent only gets yes/no answers and credential-injected fetches.
>
> How to try it (free, 2 minutes): sign in with email at <live link>, issue a card, open /terminal3, connect (one wallet signature, your own DID), seal a payee + a credential, grant. Connect the card URL to Claude Code / Cursor / any MCP client and call `pay_payee` or `private_fetch`.
>
> Every call shows up in your Terminal 3 activity log. Feedback and bug reports: <repo issues link>.

## First users plan (real people, real DIDs)

1. **Builders you know (target 10 in week 1).** DM people already running MCP agents. Ask for one thing: connect, seal one payee, run one `pay_payee`. Offer to pair on a call. Each produces one unique DID with a delegated success.
2. **Terminal 3 community.** Post in their Telegram/Discord with the announcement above; answer every question with a screenshot from the real Activity panel.
3. **MCP client communities** (Claude Code, Cursor, OpenClaw). Share the one-line install and the `private_fetch` use case (agents calling paid APIs without holding the key).
4. **Office hours.** Two 30-minute slots in week 2 where people connect live; record with consent for a second clip.
5. **Weekly proof post.** Every Friday, export `/api/t3/traction?format=csv`, post the unique-DID count and a redacted screenshot. Numbers only ever come from that export.

## What we will not do

- No test accounts, scripted sign-ups, or self-made DIDs to pad the count.
- No scripts that call the contract to consume credits.
- No "demo mode" rows in any metric: `demo=1` rows are excluded from every number and export.
- No posting of DIDs, addresses or request ids of real users without their consent.
