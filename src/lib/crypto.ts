import type { BookPayload, EncryptedVaultFile } from "../types.ts";

export const PBKDF2_ITERATIONS = 600_000;

function getSubtleCrypto(): SubtleCrypto {
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  throw new Error("Web Crypto API (crypto.subtle) is required in this environment.");
}

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Derives an AES-256-GCM key from a user passphrase using PBKDF2-SHA256.
 * Works identically in modern browsers and Node.js 18+ via Web Crypto.
 */
async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: KeyUsage[]
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    usage
  );
}

/**
 * Encrypts a structured BookPayload into an authenticated AES-256-GCM vault envelope.
 */
export async function encryptBookPayload(
  payload: BookPayload,
  passphrase: string,
  iterations = PBKDF2_ITERATIONS
): Promise<EncryptedVaultFile> {
  if (!passphrase || passphrase.trim().length < 4) {
    throw new Error("Passphrase must be at least 4 characters long.");
  }
  const subtle = getSubtleCrypto();
  const salt = getRandomBytes(16);
  const iv = getRandomBytes(12);
  const key = await deriveAesKey(passphrase, salt, iterations, ["encrypt"]);

  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const encryptedBuffer = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as BufferSource,
    },
    key,
    encoded
  );

  return {
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
  };
}

/**
 * Decrypts an EncryptedVaultFile in memory. Throws if the passphrase is wrong
 * or if the ciphertext has been tampered with (GCM tag verification failure).
 */
export async function decryptBookVault(
  vault: EncryptedVaultFile,
  passphrase: string
): Promise<BookPayload> {
  if (vault.version !== 1 || vault.cipher !== "AES-256-GCM" || vault.kdf !== "PBKDF2-SHA256") {
    throw new Error("Unsupported encrypted vault format.");
  }

  const subtle = getSubtleCrypto();
  const salt = base64ToBytes(vault.salt);
  const iv = base64ToBytes(vault.iv);
  const ciphertext = base64ToBytes(vault.ciphertext);

  const key = await deriveAesKey(passphrase, salt, vault.iterations, ["decrypt"]);

  let decryptedBuffer: ArrayBuffer;
  try {
    decryptedBuffer = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv as BufferSource,
      },
      key,
      ciphertext as BufferSource
    );
  } catch {
    throw new Error("Invalid access code or corrupted vault.");
  }

  const decoded = new TextDecoder().decode(decryptedBuffer);
  const parsed = JSON.parse(decoded) as BookPayload;
  if (!parsed || !Array.isArray(parsed.chunks)) {
    throw new Error("Decrypted vault payload is malformed.");
  }
  return parsed;
}
