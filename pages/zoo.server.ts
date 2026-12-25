import { defineHandler, defineHead } from 'void';
import { getSessionUser, loginPath } from '../src/server/auth';
import { requestOrigin } from '../src/server/cookies';
import { redirectTo } from '../src/server/http';
import type { Env, SessionUser } from '../src/server/types';

export type Props = {
  user: SessionUser | null;
  linked: boolean;
  enabled: boolean;
  loginUrl: string;
};

export const head = defineHead<Props>(() => ({ title: 'Zoo 連携' }));

export const loader = defineHandler(async (c): Promise<Props> => {
  c.header('Cache-Control', 'private, no-store');
  c.header('Content-Security-Policy', "frame-ancestors 'none'");
  const user = await getSessionUser(c);
  const env = c.env as Env;
  const linked =
    !!user &&
    !!(await env.DB.prepare('SELECT 1 FROM zoo_account_links WHERE user_id = ?')
      .bind(user.id)
      .first());
  return {
    user,
    linked,
    enabled: /^[a-f0-9]{64}$/.test(env.ZOO_SYNC_TOKEN_SHA256 ?? ''),
    loginUrl: loginPath(c, '/zoo'),
  };
});

export const action = defineHandler(async (c) => {
  if (c.req.header('origin') !== requestOrigin(c)) return c.text('Forbidden', 403);
  const user = await getSessionUser(c);
  if (!user) return redirectTo(c, loginPath(c, '/zoo'));
  const body = await c.req.parseBody();
  if (body.user !== user.id)
    return c.text('アカウントが変わりました。ページを開き直してください。', 403);
  const env = c.env as Env;
  if (body.action === 'connect') {
    if (!/^[a-f0-9]{64}$/.test(env.ZOO_SYNC_TOKEN_SHA256 ?? ''))
      return c.text('Zoo 連携は利用できません。', 503);
    await env.DB.prepare(
      'INSERT OR IGNORE INTO zoo_account_links (user_id, linked_at) VALUES (?, ?)',
    )
      .bind(user.id, Date.now())
      .run();
  } else if (body.action === 'disconnect') {
    await env.DB.prepare('DELETE FROM zoo_account_links WHERE user_id = ?').bind(user.id).run();
  } else {
    return c.text('Bad request', 400);
  }
  return redirectTo(c, '/zoo');
});
