import type { CloudContext } from 'void';
import { jsonError } from './http';
import { ensureSchema } from './schema';
import type { Env } from './types';

export async function authorizeZoo(c: CloudContext) {
  c.header('Cache-Control', 'private, no-store');
  const env = c.env as Env;
  const hashes = env.ZOO_SYNC_TOKEN_SHA256;
  if (typeof hashes !== 'string' || !/^[0-9a-f]{64}(,[0-9a-f]{64})?$/i.test(hashes))
    return jsonError(c, 503, 'sync unavailable');
  const bearer = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '');
  if (!bearer) return jsonError(c, 401, 'invalid credentials');
  const bytes = new TextEncoder().encode(bearer[1]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let matched = 0;
  for (const hash of hashes.split(',')) {
    let difference = 0;
    for (let i = 0; i < 32; i++) {
      difference |= digest[i] ^ Number.parseInt(hash.slice(2 * i, 2 * i + 2), 16);
    }
    matched |= Number(difference === 0);
  }
  if (!matched) return jsonError(c, 401, 'invalid credentials');
  const input = (await c.req.json().catch(() => null)) as {
    page_id?: unknown;
    cursor?: unknown;
    query?: unknown;
  } | null;
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    'subject' in input ||
    'issuer' in input
  )
    return jsonError(c, 400, 'invalid request');
  await ensureSchema(env.DB);
  return { db: env.DB, input };
}
