export interface EncryptedPayload {
  version: 1;
  iv: string;
  data: string;
}

export interface EncryptedBytes {
  iv: string;
  data: Uint8Array<ArrayBuffer>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(length)));
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

export async function derivePdfKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toArrayBuffer(salt), iterations: 310_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptRawBytes(key: CryptoKey, plaintext: Uint8Array): Promise<EncryptedBytes> {
  const iv = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(plaintext)
  );
  return { iv: toBase64(iv), data: new Uint8Array(ciphertext) };
}

export async function encryptBytes(key: CryptoKey, plaintext: Uint8Array): Promise<EncryptedPayload> {
  const encrypted = await encryptRawBytes(key, plaintext);
  return { version: 1, iv: encrypted.iv, data: toBase64(encrypted.data) };
}

export async function decryptRawBytes(key: CryptoKey, iv: string, ciphertext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(fromBase64(iv)) },
    key,
    toArrayBuffer(ciphertext)
  );
  return new Uint8Array(plaintext);
}

export async function decryptBytes(key: CryptoKey, payload: EncryptedPayload): Promise<Uint8Array> {
  return decryptRawBytes(key, payload.iv, fromBase64(payload.data));
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<EncryptedPayload> {
  return encryptBytes(key, textEncoder.encode(JSON.stringify(value)));
}

export async function decryptJson<T>(key: CryptoKey, payload: EncryptedPayload): Promise<T> {
  return JSON.parse(textDecoder.decode(await decryptBytes(key, payload))) as T;
}

export function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  const payload = value as Partial<EncryptedPayload> | null;
  return Boolean(
    payload &&
    payload.version === 1 &&
    typeof payload.iv === "string" &&
    typeof payload.data === "string"
  );
}
