import crypto from 'crypto';
import pkg from 'agora-token';

const { RtcTokenBuilder, RtcRole } = pkg;

export const AGORA_TOKEN_EXPIRY_SECONDS = 1800; // 30 minutes

export function getAgoraConfig(): { appId: string; appCertificate: string } | null {
  const appId = process.env.AGORA_APP_ID?.trim() || '';
  const appCertificate = process.env.AGORA_APP_CERTIFICATE?.trim() || '';
  if (!appId || !appCertificate) {
    return null;
  }
  return { appId, appCertificate };
}

/**
 * Generates a deterministic, tenant-isolated Agora channel name <= 64 ASCII chars.
 */
export function buildTenantChannelName(companyId: number, conversationId: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${companyId}:${conversationId}`)
    .digest('hex')
    .slice(0, 24);
  return `call_${companyId}_${hash}`;
}

/**
 * Deterministically maps a string userId to a positive 32-bit integer UID for Agora RTC.
 */
export function deriveAgoraUid(userId: string): number {
  const hash = crypto.createHash('sha256').update(userId).digest();
  const raw = hash.readUInt32BE(0) & 0x7fffffff;
  return raw === 0 ? 1 : raw;
}

export function mintAgoraVoiceTokenForChannel(
  channelName: string,
  userId: string
): { appId: string; channelName: string; token: string; uid: number; expiresIn: number } | null {
  const config = getAgoraConfig();
  if (!config) {
    return null;
  }

  const uid = deriveAgoraUid(userId);
  const expiresIn = AGORA_TOKEN_EXPIRY_SECONDS;

  const token = RtcTokenBuilder.buildTokenWithUid(
    config.appId,
    config.appCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    expiresIn,
    expiresIn
  );

  return {
    appId: config.appId,
    channelName,
    token,
    uid,
    expiresIn,
  };
}

export function mintAgoraVoiceToken(
  companyId: number,
  conversationId: string,
  userId: string
): { appId: string; channelName: string; token: string; uid: number; expiresIn: number } | null {
  const channelName = buildTenantChannelName(companyId, conversationId);
  return mintAgoraVoiceTokenForChannel(channelName, userId);
}
