import { createHmac, timingSafeEqual } from 'node:crypto';

export const launcherCodePattern = /^[\w-]{43}$/;

export function launchSignature(secret, purpose, nonce, code = '') {
  return createHmac('sha256', secret).update(JSON.stringify([purpose, nonce, code])).digest('hex');
}

export function matchingSignature(value, expected) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) &&
    timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'));
}
