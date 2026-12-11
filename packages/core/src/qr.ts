import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * QR token: `T<ticketId>-<nonce>-<signature>`. Signature = HMAC-SHA256(secret, ticketId.nonce.eventId),
 * truncated to 20 base32-ish chars. Short enough to type by hand at the gate.
 * A transfer creates a new ticket row with a new nonce, so the old token stops matching any valid ticket.
 */
export function newNonce(): string {
  return randomBytes(5).toString('hex');
}

function sign(secret: string, ticketId: bigint | number | string, nonce: string, eventId: string): string {
  return createHmac('sha256', secret)
    .update(`${ticketId}.${nonce}.${eventId}`)
    .digest('base64url')
    .replace(/[-_]/g, '')
    .slice(0, 20)
    .toUpperCase();
}

export function qrToken(secret: string, ticketId: bigint | number | string, nonce: string, eventId: string): string {
  return `T${ticketId}-${nonce}-${sign(secret, ticketId, nonce, eventId)}`;
}

export type ParsedQr = { ticketId: bigint; nonce: string; signature: string };

export function parseQr(code: string): ParsedQr | null {
  const m = /^T(\d{1,18})-([0-9a-f]{10})-([A-Z0-9]{20})$/i.exec(code.trim());
  if (!m) return null;
  return { ticketId: BigInt(m[1]!), nonce: m[2]!.toLowerCase(), signature: m[3]!.toUpperCase() };
}

export function verifyQr(secret: string, parsed: ParsedQr, eventId: string): boolean {
  const expected = Buffer.from(sign(secret, parsed.ticketId, parsed.nonce, eventId));
  const actual = Buffer.from(parsed.signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
