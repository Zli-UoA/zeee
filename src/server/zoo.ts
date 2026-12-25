import { timingSafeEqual } from 'node:crypto';
import type { CloudContext } from 'void';
import { sha256Hex } from './crypto';
import { jsonError } from './http';
import { ensureSchema } from './schema';
import type { Env } from './types';

// Zoo authenticates the caller and resolves the AuthZ identity. Never accept a
// browser session, an AuthZ access token, or a username as a service credential.
export async function authorizeZoo(c: CloudContext) {
  c.header('Cache-Control', 'private, no-store');
  const env = c.env as Env;
  const digest = env.ZOO_SYNC_TOKEN_SHA256;
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return jsonError(c, 503, 'sync unavailable');
  const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(c.req.header('authorization') ?? '');
  const encode = new TextEncoder();
  if (!bearer || !timingSafeEqual(encode.encode(await sha256Hex(bearer[1])), encode.encode(digest)))
    return jsonError(c, 401, 'invalid credentials');

  const input = (await c.req.json().catch(() => null)) as {
    issuer?: unknown;
    subject?: unknown;
    page_id?: unknown;
    cursor?: unknown;
    query?: unknown;
  } | null;
  if (
    !input ||
    !env.AUTHZ_ISSUER ||
    input.issuer !== env.AUTHZ_ISSUER ||
    typeof input.subject !== 'string' ||
    !input.subject
  )
    return jsonError(c, 403, 'account not linked');

  await ensureSchema(env.DB);
  // Both the account grant and the current Zeee identity are checked on every read.
  const account = await env.DB.prepare(
    'SELECT u.id FROM app_user u JOIN zoo_account_links l ON l.user_id = u.id WHERE u.issuer = ? AND u.subject = ?',
  )
    .bind(input.issuer, input.subject)
    .first();
  if (!account) return jsonError(c, 403, 'account not linked');
  return { db: env.DB, input };
}
