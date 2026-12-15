import crypto from 'crypto';

const ENCRYPTED_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

/**
 * Reads and validates CHAT_ENCRYPTION_KEY at runtime (never top-level before dotenv.config()).
 */
function getChatEncryptionKey(): Buffer {
  const raw = process.env.CHAT_ENCRYPTION_KEY?.trim();
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      'CHAT_ENCRYPTION_KEY is missing or invalid. Expected a 64-character hex string (32 bytes).'
    );
  }
  return Buffer.from(raw, 'hex');
}

/**
 * Encrypts chat plaintext using AES-256-GCM.
 * Format: enc:v1:<12-byte-iv-hex>:<16-byte-authTag-hex>:<ciphertext-hex>
 */
export function encryptChatText(plaintext: string): string {
  if (!plaintext) return plaintext;
  if (plaintext.startsWith(ENCRYPTED_PREFIX)) return plaintext;

  const key = getChatEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts stored chat content. Backward-compatible with legacy plaintext rows.
 */
export function decryptChatText(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;

  try {
    const key = getChatEncryptionKey();
    const payload = stored.slice(ENCRYPTED_PREFIX.length);
    const parts = payload.split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed encrypted payload');
    }

    const [ivHex, authTagHex, ciphertextHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const ciphertext = Buffer.from(ciphertextHex, 'hex');

    if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      throw new Error('Invalid IV or auth tag length');
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    console.error('[ChatCrypto] Failed to decrypt message:', err instanceof Error ? err.message : 'Unknown error');
    return '[Unable to decrypt message]';
  }
}
