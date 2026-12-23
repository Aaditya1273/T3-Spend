// The owner's EthSign handler. The node hands the WASM a 32-byte challenge; the SDK's
// own handler (`metamask_sign`) wraps it in this exact SIWE text and personal_signs it.
// Here the text is built server-side and the SIGNATURE comes from the owner's Privy
// embedded wallet in the browser, so the owner gets a T3N DID bound to the wallet they
// already have. Template verified against metamask_sign's output (test/siwe.test.ts).

import type { GuestToHostHandler } from "@terminal3/t3n-sdk";

export const SIWE_TTL_MS = 5 * 60_000;

export function buildSiweMessage(address: string, challengeB64: string, domain: string, now = new Date()): string {
  const nonce = "0x" + Buffer.from(challengeB64, "base64").toString("hex");
  const issued = now.toISOString();
  const expires = new Date(now.getTime() + SIWE_TTL_MS).toISOString();
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    address.toLowerCase(),
    "",
    "",
    "URI: https://t3n.io",
    "Version: 1",
    "Chain ID: 1",
    `Nonce: ${nonce}`,
    `Issued At: ${issued}`,
    `Expiration Time: ${expires}`,
  ].join("\n");
}

/** The 65-byte signature as base64, from the browser's 0x-hex personal_sign output. */
export function signatureToB64(sigHex: string): string {
  const hex = sigHex.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{130}$/.test(hex)) throw new Error("signature must be 65 bytes of hex");
  return Buffer.from(hex, "hex").toString("base64");
}

export type Relay = {
  handler: GuestToHostHandler;
  /** resolves once the WASM has asked for a signature: the text to show the wallet */
  message: Promise<string>;
  /** hand back the wallet's signature (0x hex) */
  resolve: (sigHex: string) => void;
  reject: (e: Error) => void;
};

/** An EthSign handler that parks the SIWE text for the browser and waits for its signature. */
export function makeRelay(address: string, domain: string): Relay {
  let giveMessage!: (m: string) => void;
  const message = new Promise<string>((r) => (giveMessage = r));
  let giveSig!: (s: string) => void;
  let failSig!: (e: Error) => void;
  const sig = new Promise<string>((r, j) => {
    giveSig = r;
    failSig = j;
  });
  let text = "";
  const handler: GuestToHostHandler = async (req) => {
    const challenge = req.challenge;
    if (typeof challenge !== "string") throw new Error("EthSign: missing challenge");
    text = buildSiweMessage(address, challenge, domain);
    giveMessage(text);
    const signature = signatureToB64(await sig);
    return new TextEncoder().encode(JSON.stringify({ host_to_guest: "EthSign", message: text, signature }));
  };
  return { handler, message, resolve: (s) => giveSig(s), reject: (e) => failSig(e) };
}
