// @t3spend/server: the one always-on Bun process: MCP endpoint (/c/<secret>/mcp, /mcp),
// dashboard API (/api), OAuth AS. Terminal 3 calls go to the Node sidecar (packages/t3)
// over the loopback bridge; this process never loads the T3N SDK.

import { reconcilePending } from "@t3spend/engine";
import { createApp } from "./app";
import { envInt, realDeps } from "./deps";
import { syncT3Usage } from "./t3/sync";

const deps = await realDeps();
const app = createApp(deps);
const port = envInt("PORT", 4070);

// Reconcile sweep: charges left "pending" (confirm timed out) hold budget until
// settled. Re-check them against chain logs periodically. 0 disables (tests).
const reconcileMs = envInt("T3SPEND_RECONCILE_INTERVAL_MS", 300_000);
if (reconcileMs > 0) {
  setInterval(() => {
    reconcilePending({ store: deps.store, relayer: deps.relayer }).then(
      (r) => {
        if (r.reconciled) console.log(`[reconcile] settled ${r.reconciled} stuck charge(s)`);
      },
      () => {}, // sweep errors are non-fatal; next tick retries
    );
  }, reconcileMs);
} else {
  console.log("[reconcile] sweep DISABLED (T3SPEND_RECONCILE_INTERVAL_MS=0): stuck pending charges will hold budget");
}

// Traction mirror: copy new org activity-log rows into t3_usage (real calls only).
const syncMs = envInt("T3_USAGE_SYNC_INTERVAL_MS", 300_000);
if (deps.bridge && syncMs > 0) {
  const bridge = deps.bridge;
  const tick = () =>
    syncT3Usage(bridge, deps.t3).then(
      (r) => {
        if (r.added) console.log(`[t3] mirrored ${r.added} activity row(s)`);
      },
      (e) => console.warn("[t3] activity sync failed:", e instanceof Error ? e.message : String(e)),
    );
  setTimeout(tick, 5_000);
  setInterval(tick, syncMs);
} else if (!deps.bridge) {
  console.log("[t3] Terminal 3 lane DISABLED (T3_BRIDGE_TOKEN unset)");
}

Bun.serve({ port, fetch: app.fetch, idleTimeout: 120 });

console.log(`T3 Spend server listening on :${port}`);
