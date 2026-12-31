import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const VERSION_PREFIX = 'v1';

export class SelfNoteCryptoConfigError extends Error {
  constructor(message = 'Note encryption is not configured') {
    super(message);
    this.name = 'SelfNoteCryptoConfigError';
  }
}

export class SelfNoteDecryptError extends Error {
  constructor(message = 'Failed to decrypt note') {
    super(message);
    this.name = 'SelfNoteDecryptError';
  }
}

function getEncryptionKey(): Buffer {
  const raw = process.env.SELF_NOTE_ENCRYPTION_KEY?.trim() || '';
  if (!KEY_HEX_RE.test(raw)) {
    throw new SelfNoteCryptoConfigError('Note encryption is not configured');
  }
  return Buffer.from(raw, 'hex');
}

function buildAad(companyId: number, userId: string): Buffer {
  return Buffer.from(`${companyId}:${userId}`, 'utf8');
}

/**
 * Encrypts a UTF-8 string using AES-256-GCM bound to (companyId, userId) AAD.
 * Output format: `v1:<ivHex(24)>:<authTagHex(32)>:<cipherHex>`
 */
export function encryptSelfNoteText(
  plaintext: string,
  companyId: number,
  userId: string
): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(buildAad(companyId, userId));

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${VERSION_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a `v1:<ivHex>:<authTagHex>:<cipherHex>` payload using AES-256-GCM and AAD.
 */
export function decryptSelfNoteText(
  payload: string,
  companyId: number,
  userId: string
): string {
  const key = getEncryptionKey();
  if (!payload || typeof payload !== 'string') {
    throw new SelfNoteDecryptError('Invalid encrypted note payload');
  }

  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new SelfNoteDecryptError('Unsupported encrypted note format');
  }

  const [, ivHex, authTagHex, cipherHex] = parts;
  if (!/^[0-9a-fA-F]{24}$/.test(ivHex) || !/^[0-9a-fA-F]{32}$/.test(authTagHex)) {
    throw new SelfNoteDecryptError('Malformed encryption metadata');
  }

  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const ciphertext = cipherHex ? Buffer.from(cipherHex, 'hex') : Buffer.alloc(0);

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(buildAad(companyId, userId));
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new SelfNoteDecryptError('Note decryption authentication failed');
  }
}
