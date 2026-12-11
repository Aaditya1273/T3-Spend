// The relay must produce byte-for-byte the SIWE text the SDK's own EthSign handler
// signs (apart from the two timestamps), or the node rejects the owner's signature.
// Offline: a throwaway key signs nothing that reaches the network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { eth_get_address, metamask_sign } from "@terminal3/t3n-sdk";
import { buildSiweMessage, makeRelay, signatureToB64 } from "../src/siwe.ts";

const stripTimes = (m: string) => m.split("\n").filter((l) => !/^(Issued At|Expiration Time): /.test(l)).join("\n");

test("buildSiweMessage matches metamask_sign's template", async () => {
  const key = "0x" + randomBytes(32).toString("hex");
  const address = eth_get_address(key);
  const challenge = randomBytes(32).toString("base64");
  const out = await metamask_sign(address, undefined, key)({ guest_to_host: "EthSign", challenge });
  const sdk = JSON.parse(Buffer.from(out).toString("utf8")) as { message: string; signature: string };
  assert.equal(stripTimes(buildSiweMessage(address, challenge, "localhost")), stripTimes(sdk.message));
  assert.equal(Buffer.from(sdk.signature, "base64").length, 65);
  const ttl = buildSiweMessage(address, challenge, "localhost", new Date(0));
  assert.match(ttl, /Issued At: 1970-01-01T00:00:00.000Z\nExpiration Time: 1970-01-01T00:05:00.000Z$/);
});

test("relay parks the message and returns the signature as 65 base64 bytes", async () => {
  const relay = makeRelay("0xABCDEF0123456789abcdef0123456789ABCDEF01", "t3spend.example");
  const challenge = randomBytes(32).toString("base64");
  const reply = relay.handler({ guest_to_host: "EthSign", challenge });
  const message = await relay.message;
  assert.match(message, /^t3spend.example wants you to sign in/);
  assert.match(message, /\n0xabcdef0123456789abcdef0123456789abcdef01\n/);
  relay.resolve("0x" + "ab".repeat(65));
  const json = JSON.parse(Buffer.from(await reply).toString("utf8")) as { host_to_guest: string; message: string; signature: string };
  assert.equal(json.host_to_guest, "EthSign");
  assert.equal(json.message, message);
  assert.equal(Buffer.from(json.signature, "base64").length, 65);
  assert.throws(() => signatureToB64("0x1234"), /65 bytes/);
});
