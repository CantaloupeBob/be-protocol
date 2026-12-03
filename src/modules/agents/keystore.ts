import { createHash } from "node:crypto";
import type { Hex } from "viem";
import { decryptSecret } from "../../lib/crypto.js";
import type { Agent } from "../../db/schema.js";

/** Decrypts an agent's private key. Only call right before signing; don't keep the result around. */
export function agentPrivateKey(agent: Agent): Hex {
  if (
    agent.status !== "active" ||
    !agent.encryptedPrivateKey ||
    !agent.privateKeyNonce ||
    !agent.encryptedDek ||
    !agent.dekNonce
  ) {
    throw new Error(`Agent ${agent.id} has no usable key (status ${agent.status})`);
  }
  const key = decryptSecret({
    encryptedValue: agent.encryptedPrivateKey,
    valueNonce: agent.privateKeyNonce,
    encryptedDek: agent.encryptedDek,
    dekNonce: agent.dekNonce,
  });
  return key as Hex;
}

/** Short fingerprint for logs; never log keys. */
export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}
