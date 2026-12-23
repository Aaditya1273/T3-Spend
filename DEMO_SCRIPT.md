# Demo script (3 minutes)

Record at 1080p with the dashboard on the left half and a terminal (MCP client) on the right. Everything shown is live on T3N testnet + Base Sepolia. No seeded data.

## Before recording

- Sidecar, server and dashboard running (`bun run t3:sidecar`, `bun dev`, `bun run dashboard`).
- Signed in once so Privy is warm. One card already issued ("Agent Card", $100 / week).
- An MCP client configured with the card URL (Claude Code: `claude mcp add t3spend <card url>`).
- A real test API key for one HTTPS host you control or a public key-gated API (e.g. a free tier), ready to paste.
- `/terminal3` open, not yet connected.

## 0:00 – 0:25 · the problem

> "Agents that spend money need two things nobody should paste into a chat: where the money goes, and the API keys they pay with. T3 Spend gives an agent a spending card with a budget, and keeps those two secrets in a Terminal 3 enclave."

Show the dashboard card: budget, per-payment cap, expiry.

## 0:25 – 0:55 · identity

Open **/terminal3**. Click **Connect Terminal 3**.

> "One signature from the wallet I already have. The Terminal 3 node issues my own DID, no new account. My first connection moves a small credit to that DID so my own calls are metered to me."

Point at the DID, the *Session live* chip and the credit line.

## 0:55 – 1:30 · the vault

Add a payee: `landlord`, a Base Sepolia address, cap `500`. Add a credential: the API host, `Authorization`, the key. Click **Seal in enclave**.

> "This record is written by the contract's `store` function, which refuses any delegated caller: only I can write or forget it, and nothing reads it back. Not the server, not the agent, not me."

Show *Sealed: 1 payee, 1 credential*. Scroll to **Activity**: the `store` call is already there, labelled `spend_op=store`.

## 1:30 – 1:50 · consent

Tick **resolve-payee** and **fetch**, type the API host in allowed hosts, click **Grant**.

> "A Member Delegation grant on the Terminal 3 node: the T3 Spend agent may call these two functions, for me, and reach this one host. I can revoke it any time and the node refuses the next call before the enclave even runs."

## 1:50 – 2:35 · the agent

Terminal: list tools. `pay_payee` and `private_fetch` are now present.

> "The tool list mirrors my grant."

Ask the agent: *pay the landlord 12.50 USDC for rent*. Show the receipt: confirmed, amount, fee, tx hash. Click the Basescan link.

> "The agent named a payee. The enclave answered yes and handed the address to the server only. The card's own limits still applied."

Ask: *pay the landlord 900*. Show the typed refusal `payee_not_allowed · over_payee_max`.

Ask: *fetch <https://host/endpoint>*. Show the response body.

> "The request left from inside the enclave with my key injected. The agent saw the answer, never the key. A host I didn't list comes back `egress denied`."

## 2:35 – 3:00 · proof

Back in the dashboard, **Activity**: `resolve allowed=true`, `resolve allowed=false reason=over_payee_max`, `fetch host=… credential=true`, each attributed to the agent DID acting for mine.

Open **/admin/traction** (admin token): unique DIDs, calls per DID, credits moved, CSV export.

> "Every row is copied from the Terminal 3 activity log. No seeding, no synthetic users. Built on the Terminal 3 Agent Developer Kit, open source, link below."

End card: repo URL, live URL, @terminal3io.
