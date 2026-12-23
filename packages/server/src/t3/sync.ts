// Mirror the org activity log into t3_usage. Pulls newest-first pages from the node and
// stops once it reaches rows it already has. Copies only; nothing is synthesised.

import type { Bridge } from "./bridge";
import type { T3Store } from "./store";

export async function syncT3Usage(bridge: Bridge, t3: T3Store, pageLimit = 500): Promise<{ added: number }> {
  const known = t3.maxUsageSeq();
  let before: number | undefined;
  let added = 0;
  for (let pages = 0; pages < 50; pages++) {
    const page = await bridge.activity({ before_seq: before, limit: pageLimit });
    const fresh = page.entries.filter((e) => e.seq_no > known);
    added += t3.upsertUsage(fresh);
    // reached rows we already hold (or the window is exhausted): done
    if (fresh.length < page.entries.length || page.next_seq === null) break;
    before = page.next_seq;
  }
  return { added };
}
