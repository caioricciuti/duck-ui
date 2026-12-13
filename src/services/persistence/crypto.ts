/**
 * Web Crypto API helpers for encrypting sensitive data at rest.
 * Uses AES-256-GCM for encryption and PBKDF2 for password-based key derivation.
 *
 * Key storage is handled via IndexedDB ("duck-ui-keys"), keeping encryption keys
 * separate from the encrypted data in the system database. A profile with a
 * password stores its key sealed: encrypted with a second key that is derived
 * from the password at each unlock and never written down.
 */

const KEY_DB_NAME = "duck-ui-keys";
const KEY_STORE_NAME = "encryption-keys";
const KEY_DB_VERSION = 1;

const ALGORITHM = "AES-GCM";
const KEY_LENGTH = 256;
const IV_LENGTH = 12; // 96 bits recommended for AES-GCM
const SALT_LENGTH = 16;
/** OWASP's figure for PBKDF2-HMAC-SHA256. Stored per record, so it can grow. */
const PBKDF2_ITERATIONS = 600_000;
/** Profiles up to 2.6.0: the derived key encrypted the data directly. */
const LEGACY_PBKDF2_ITERATIONS = 100_000;

// ─── Base64 helpers (avoids stack overflow with large arrays) ────────────────

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ─── IndexedDB key storage ───────────────────────────────────────────────────

function openKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(KEY_DB_NAME, KEY_DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(KEY_STORE_NAME)) {
        db.createObjectStore(KEY_STORE_NAME, { keyPath: "profileId" });
      }
    };
  });
}

/** A profile's key, encrypted with a key derived from its password. */
export interface SealedKey {
  salt: number[];
  iterations: number;
  data: string;
}

/**
 * What is stored for a profile: `key` without a password, `sealed` with one.
 * Profiles with a password from 2.6.0 or older have a `salt` instead, and the
 * raw `key` beside it.
 */
export interface StoredKey {
  key?: CryptoKey;
  salt?: Uint8Array;
  sealed?: SealedKey;
}

interface KeyRecord {
  profileId: string;
  key?: string;
  salt?: number[];
  sealed?: SealedKey;
}

/** Stores the generated key of a profile without a password. */
export async function storeKeyForProfile(profileId: string, key: CryptoKey): Promise<void> {
  await putKeyRecord({ profileId, key: await exportKey(key) });
}

/**
 * Stores the sealed key of a password-protected profile. Replaces the whole
 * record, so the raw key and the salt of an older version are removed.
 */
export async function storeSealedKeyForProfile(
  profileId: string,
  sealed: SealedKey
): Promise<void> {
  await putKeyRecord({ profileId, sealed });
}

async function putKeyRecord(record: KeyRecord): Promise<void> {
  const db = await openKeyDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEY_STORE_NAME, "readwrite");
    const store = tx.objectStore(KEY_STORE_NAME);
    store.put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("Transaction aborted"));
    };
  });
}

export async function loadKeyForProfile(profileId: string): Promise<StoredKey | null> {
  const db = await openKeyDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEY_STORE_NAME, "readonly");
    const store = tx.objectStore(KEY_STORE_NAME);
    const request = store.get(profileId);
    tx.oncomplete = () => {
      db.close();
      const record = request.result as KeyRecord | undefined;
      if (!record) {
        resolve(null);
        return;
      }
      const salt = record.salt ? new Uint8Array(record.salt) : undefined;
      if (!record.key) {
        resolve({ salt, sealed: record.sealed });
        return;
      }
      importKey(record.key)
        .then((key) => resolve({ key, salt }))
        .catch(reject);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("Transaction aborted"));
    };
  });
}

export async function deleteKeyForProfile(profileId: string): Promise<void> {
  const db = await openKeyDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEY_STORE_NAME, "readwrite");
    const store = tx.objectStore(KEY_STORE_NAME);
    store.delete(profileId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error("Transaction aborted"));
    };
  });
}

// ─── Key generation & derivation ─────────────────────────────────────────────

export async function generateEncryptionKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: ALGORITHM, length: KEY_LENGTH }, true, [
    "encrypt",
    "decrypt",
  ]);
}

export function generateSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
}

/** Not exportable unless asked, so the key cannot end up in storage by accident. */
export async function deriveKeyFromPassword(
  password: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
  extractable = false
): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: ALGORITHM, length: KEY_LENGTH },
    extractable,
    ["encrypt", "decrypt"]
  );
}

/** Encrypts an exportable profile key with a password, under a fresh salt. */
export async function sealKey(key: CryptoKey, password: string): Promise<SealedKey> {
  const salt = generateSalt();
  const passwordKey = await deriveKeyFromPassword(password, salt);
  return {
    salt: Array.from(salt),
    iterations: PBKDF2_ITERATIONS,
    data: await encrypt(await exportKey(key), passwordKey),
  };
}

/** Opens a profile key with its password. Rejects when the password is wrong. */
export async function unsealKey(sealed: SealedKey, password: string): Promise<CryptoKey> {
  const salt = new Uint8Array(sealed.salt);
  const passwordKey = await deriveKeyFromPassword(password, salt, sealed.iterations);
  return importKey(await decrypt(sealed.data, passwordKey), false);
}

/**
 * The key of a profile from 2.6.0 or older. Exportable so it can be sealed:
 * the data stays encrypted with the same key, and once the old salt is gone
 * that key can only be reached through the sealed copy.
 */
export function deriveLegacyKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  return deriveKeyFromPassword(password, salt, LEGACY_PBKDF2_ITERATIONS, true);
}

// ─── Encrypt / Decrypt ──────────────────────────────────────────────────────

export async function encrypt(plaintext: string, key: CryptoKey): Promise<string> {
  const encoder = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv },
    key,
    encoder.encode(plaintext)
  );
  // Concatenate IV + ciphertext and base64 encode
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return uint8ArrayToBase64(combined);
}

export async function decrypt(encoded: string, key: CryptoKey): Promise<string> {
  const combined = base64ToUint8Array(encoded);
  const iv = combined.slice(0, IV_LENGTH);
  const ciphertext = combined.slice(IV_LENGTH);
  const plaintext = await crypto.subtle.decrypt({ name: ALGORITHM, iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}

// ─── Key export / import (for IndexedDB storage) ────────────────────────────

export async function exportKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey("raw", key);
  return uint8ArrayToBase64(new Uint8Array(raw));
}

export async function importKey(exported: string, extractable = true): Promise<CryptoKey> {
  const raw = base64ToUint8Array(exported);
  return crypto.subtle.importKey(
    "raw",
    raw.buffer as ArrayBuffer,
    { name: ALGORITHM, length: KEY_LENGTH },
    extractable,
    ["encrypt", "decrypt"]
  );
}
