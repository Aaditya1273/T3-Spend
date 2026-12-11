import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setEnvVarIn } from "../src/env.ts";

test("setEnvVar replaces the first empty line, drops duplicates, appends when missing", () => {
  const file = join(mkdtempSync(join(tmpdir(), "t3env-")), ".env");
  writeFileSync(file, "# header\nORG_DID=\nAGENT_DID=old\nAGENT_DID=older\n");
  setEnvVarIn(file, "ORG_DID", "did:t3n:" + "1".repeat(40));
  setEnvVarIn(file, "AGENT_DID", "did:t3n:" + "2".repeat(40));
  setEnvVarIn(file, "CONTRACT_ID", "7");
  assert.equal(
    readFileSync(file, "utf8"),
    `# header\nORG_DID=did:t3n:${"1".repeat(40)}\nAGENT_DID=did:t3n:${"2".repeat(40)}\nCONTRACT_ID=7\n`,
  );
});
