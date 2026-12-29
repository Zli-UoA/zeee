import { createRemoteJWKSet, jwtVerify, errors } from 'jose';
import type { CloudContext } from 'void';
import { jsonError } from './http';
import { ensureSchema } from './schema';
import type { Env } from './types';

const audience = 'https://zeee.zli.works/api/zoo';
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function authorizeZoo(c: CloudContext) {
  c.header('Cache-Control', 'private, no-store');
  const env = c.env as Env;
  const issuer = env.AUTHZ_ISSUER;
  if (!issuer || !env.ZOO_OAUTH_CLIENT_ID) return jsonError(c, 503, 'sync unavailable');
  const bearer = /^Bearer ([^ ]+)$/i.exec(c.req.header('authorization') ?? '');
  if (!bearer) return jsonError(c, 401, 'invalid credentials');
  let subject: string;
  try {
    let jwks = keys.get(issuer);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(issuer + '/jwks'));
      keys.set(issuer, jwks);
    }
    const { payload } = await jwtVerify(bearer[1], jwks, {
      issuer,
      audience,
      algorithms: ['RS256'],
      typ: 'at+jwt',
      requiredClaims: ['exp', 'iat', 'sub', 'client_id'],
    });
    if (
      !payload.sub ||
      payload.client_id !== env.ZOO_OAUTH_CLIENT_ID ||
      typeof payload.scope !== 'string' ||
      !payload.scope.split(' ').includes('openid')
    )
      return jsonError(c, 403, 'invalid grant');
    subject = payload.sub;
  } catch (e) {
    // A new kid can be missing during the remote JWKS cooldown. Reject
    // the request as temporary without bypassing the issuer's fetch limit.
    if (
      e instanceof errors.JWTClaimValidationFailed ||
      e instanceof errors.JWTExpired ||
      e instanceof errors.JWTInvalid ||
      e instanceof errors.JWSInvalid ||
      e instanceof errors.JOSEAlgNotAllowed ||
      e instanceof errors.JOSENotSupported ||
      e instanceof errors.JWSSignatureVerificationFailed
    )
      return jsonError(c, 401, 'invalid credentials');
    return jsonError(c, 503, 'issuer unavailable');
  }
  const input = (await c.req.json().catch(() => null)) as {
    page_id?: unknown;
    cursor?: unknown;
    query?: unknown;
  } | null;
  if (!input || typeof input !== 'object' || 'subject' in input || 'issuer' in input)
    return jsonError(c, 400, 'invalid request');
  await ensureSchema(env.DB);
  const account = await env.DB.prepare('SELECT id FROM app_user WHERE issuer = ? AND subject = ?')
    .bind(issuer, subject)
    .first();
  if (!account) return jsonError(c, 403, 'account not linked');
  return { db: env.DB, input };
}
