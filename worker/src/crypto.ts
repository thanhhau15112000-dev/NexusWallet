import bs58 from 'bs58';
import nacl from 'tweetnacl';
import type { SealedKeystore } from './db/types.js';

export type SealedBox = {
  iv: string;
  tag: string;
  ciphertext: string;
};

export type Sealer = {
  seal: (value: unknown) => Promise<SealedBox>;
  open: <T = unknown>(box: SealedBox) => Promise<T>;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GCM_TAG_BYTES = 16;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const normalized = mod === 0 ? padded : padded + '='.repeat(4 - mod);
  return base64ToBytes(normalized);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function sha256Bytes(value: string | Uint8Array): Promise<Uint8Array> {
  const input = typeof value === 'string' ? encoder.encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(input));
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(value));
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomNonce(bytes = 16): string {
  return bytesToHex(randomBytes(bytes));
}

export function randomBase64Url(bytes = 32): string {
  return bytesToBase64Url(randomBytes(bytes));
}

/** Constant-time string compare over SHA-256 digests so timing cannot leak length or prefix. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Web Crypto HKDF-SHA256 + AES-256-GCM sealer.
 * Derives the 256-bit key once lazily and avoids synchronous scrypt CPU spikes on Workers.
 */
export function createSealer(
  masterKey: string,
  salt: Uint8Array,
  info = 'purseri-aes-gcm-v1',
): Sealer {
  if (!masterKey || masterKey.length < 8) {
    throw new Error('master key must be at least 8 characters');
  }

  let keyPromise: Promise<CryptoKey> | null = null;
  const getKey = (): Promise<CryptoKey> => {
    if (!keyPromise) {
      keyPromise = (async () => {
        const ikm = await crypto.subtle.importKey(
          'raw',
          toArrayBuffer(encoder.encode(masterKey)),
          'HKDF',
          false,
          ['deriveKey'],
        );
        return crypto.subtle.deriveKey(
          {
            name: 'HKDF',
            hash: 'SHA-256',
            salt: toArrayBuffer(salt),
            info: toArrayBuffer(encoder.encode(info)),
          },
          ikm,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        );
      })();
    }
    return keyPromise;
  };

  return {
    async seal(value) {
      const key = await getKey();
      const iv = randomBytes(12);
      const plaintext = encoder.encode(JSON.stringify(value ?? null));
      const encryptedBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(plaintext),
      );
      const encrypted = new Uint8Array(encryptedBuf);
      const ciphertext = encrypted.subarray(0, encrypted.length - GCM_TAG_BYTES);
      const tag = encrypted.subarray(encrypted.length - GCM_TAG_BYTES);
      return {
        iv: bytesToBase64(iv),
        tag: bytesToBase64(tag),
        ciphertext: bytesToBase64(ciphertext),
      };
    },
    async open<T>(box: SealedBox): Promise<T> {
      const key = await getKey();
      const iv = base64ToBytes(box.iv);
      const ciphertext = base64ToBytes(box.ciphertext);
      const tag = base64ToBytes(box.tag);
      const combined = new Uint8Array(ciphertext.length + tag.length);
      combined.set(ciphertext, 0);
      combined.set(tag, ciphertext.length);
      const decryptedBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(combined),
      );
      return JSON.parse(decoder.decode(decryptedBuf)) as T;
    },
  };
}

export function generateEd25519Keypair(): { publicKey: string; secretKey: Uint8Array } {
  const pair = nacl.sign.keyPair();
  return {
    publicKey: bs58.encode(pair.publicKey),
    secretKey: pair.secretKey,
  };
}

export async function sealSecretKey(
  masterKey: string,
  secretKey: Uint8Array,
): Promise<SealedKeystore> {
  const salt = randomBytes(16);
  const sealer = createSealer(masterKey, salt, 'purseri-keystore-v1');
  const sealed = await sealer.seal(bs58.encode(secretKey));
  return {
    version: 1,
    salt: bytesToBase64(salt),
    iv: sealed.iv,
    tag: sealed.tag,
    ciphertext: sealed.ciphertext,
  };
}

export async function openSecretKey(
  masterKey: string,
  keystore: SealedKeystore,
  expectedPublicKey?: string,
): Promise<Uint8Array> {
  const salt = base64ToBytes(keystore.salt);
  const sealer = createSealer(masterKey, salt, 'purseri-keystore-v1');
  let secretKeyBase58: string;
  try {
    secretKeyBase58 = await sealer.open<string>({
      iv: keystore.iv,
      tag: keystore.tag,
      ciphertext: keystore.ciphertext,
    });
  } catch {
    throw new Error('cannot decrypt keystore - KEYSTORE_MASTER_KEY does not match');
  }
  const secretKey = bs58.decode(secretKeyBase58);
  const publicKey = bs58.encode(secretKey.slice(32));
  if (expectedPublicKey && publicKey !== expectedPublicKey) {
    throw new Error('keystore is corrupt: public key mismatch');
  }
  return secretKey;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signCookieValue(value: string, secret: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign('HMAC', key, toArrayBuffer(encoder.encode(value)));
  return `${value}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

export async function verifyCookieValue(signed: string, secret: string): Promise<string | null> {
  const dotIndex = signed.lastIndexOf('.');
  if (dotIndex <= 0) return null;
  const value = signed.slice(0, dotIndex);
  const sigPart = signed.slice(dotIndex + 1);
  if (!sigPart) return null;
  try {
    const key = await importHmacKey(secret);
    const sigBytes = base64UrlToBytes(sigPart);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      toArrayBuffer(sigBytes),
      toArrayBuffer(encoder.encode(value)),
    );
    return valid ? value : null;
  } catch {
    return null;
  }
}

/**
 * Verify an ed25519 signature produced by Phantom's `signMessage`. Returns false
 * rather than throwing on malformed input, so a hostile body cannot crash a route.
 */
export function verifyMessageSignature(params: {
  message: string;
  signatureBase58: string;
  pubkeyBase58: string;
}): boolean {
  try {
    const signature = bs58.decode(params.signatureBase58);
    const pubkey = bs58.decode(params.pubkeyBase58);
    if (signature.length !== 64 || pubkey.length !== 32) return false;
    return nacl.sign.detached.verify(encoder.encode(params.message), signature, pubkey);
  } catch {
    return false;
  }
}
