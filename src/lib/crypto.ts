/**
 * Envelope encryption for agent private keys.
 *
 * Each secret gets a fresh 32-byte data key (DEK) which encrypts the payload;
 * the DEK is in turn encrypted with MASTER_KEY (never stored in the DB).
 * Algorithm: libsodium crypto_secretbox (XSalsa20-Poly1305), random 24-byte
 * nonces. Swapping MASTER_KEY for a KMS only changes wrapDek/unwrapDek.
 * The execution backend uses `decryptSecret` with the same MASTER_KEY.
 */
import sodium from "libsodium-wrappers";

const B64 = () => sodium.base64_variants.ORIGINAL;

export interface EncryptedEnvelope {
  encryptedValue: string;
  valueNonce: string;
  encryptedDek: string;
  dekNonce: string;
}

let masterKey: Uint8Array | null = null;

export async function initCrypto(masterKeyBase64: string): Promise<void> {
  await sodium.ready;
  let decoded: Uint8Array;
  try {
    decoded = sodium.from_base64(masterKeyBase64, B64());
  } catch {
    throw new Error("MASTER_KEY must be valid base64");
  }
  if (decoded.length !== sodium.crypto_secretbox_KEYBYTES) {
    throw new Error(
      `MASTER_KEY must decode to ${sodium.crypto_secretbox_KEYBYTES} bytes (got ${decoded.length}). Generate with: openssl rand -base64 32`,
    );
  }
  masterKey = decoded;
}

function key(): Uint8Array {
  if (!masterKey) throw new Error("Crypto not initialised — call initCrypto()");
  return masterKey;
}

export function encryptSecret(plaintext: string): EncryptedEnvelope {
  const mk = key();
  const dek = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);
  const valueNonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const dekNonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const bytes = sodium.from_string(plaintext);

  const envelope: EncryptedEnvelope = {
    encryptedValue: sodium.to_base64(
      sodium.crypto_secretbox_easy(bytes, valueNonce, dek),
      B64(),
    ),
    valueNonce: sodium.to_base64(valueNonce, B64()),
    encryptedDek: sodium.to_base64(
      sodium.crypto_secretbox_easy(dek, dekNonce, mk),
      B64(),
    ),
    dekNonce: sodium.to_base64(dekNonce, B64()),
  };

  sodium.memzero(dek);
  sodium.memzero(bytes);
  return envelope;
}

export function decryptSecret(envelope: EncryptedEnvelope): string {
  const mk = key();
  const dek = sodium.crypto_secretbox_open_easy(
    sodium.from_base64(envelope.encryptedDek, B64()),
    sodium.from_base64(envelope.dekNonce, B64()),
    mk,
  );
  try {
    const bytes = sodium.crypto_secretbox_open_easy(
      sodium.from_base64(envelope.encryptedValue, B64()),
      sodium.from_base64(envelope.valueNonce, B64()),
      dek,
    );
    const text = sodium.to_string(bytes);
    sodium.memzero(bytes);
    return text;
  } finally {
    sodium.memzero(dek);
  }
}
