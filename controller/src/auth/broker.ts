import { createHmac } from 'node:crypto';
import { BROKER_HEADERS, brokerSigningInput } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import { safeEqual, sha256, type Clock } from '../domain/core.ts';

const SKEW_MS = 60_000;

/** Checks that a call came from our host broker, says exactly this, was made just now, and was not seen before. */
export function verifyBroker(
  db: Db,
  clock: Clock,
  secret: string,
  request: { method: string; path: string; headers: Readonly<Record<string, unknown>>; body: Uint8Array },
): boolean {
  const read = (key: string): string => {
    const value = request.headers[key];
    return typeof value === 'string' ? value : '';
  };
  const timestamp = read(BROKER_HEADERS.timestamp);
  const nonce = read(BROKER_HEADERS.nonce);
  const signature = read(BROKER_HEADERS.signature);
  if (!/^\d{13}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const now = clock.now();
  if (Math.abs(now - Number(timestamp)) > SKEW_MS) return false;
  const expected = createHmac('sha256', secret)
    .update(brokerSigningInput({ timestamp, nonce, method: request.method, path: request.path, bodySha256: sha256(request.body) }))
    .digest('hex');
  if (!safeEqual(expected, signature)) return false;
  // Last, so that an unsigned caller cannot fill the table or burn a nonce.
  return (
    db.prepare('INSERT INTO broker_nonces (nonce, expires_at) VALUES (?, ?) ON CONFLICT (nonce) DO NOTHING').run(nonce, now + 2 * SKEW_MS)
      .changes === 1
  );
}
