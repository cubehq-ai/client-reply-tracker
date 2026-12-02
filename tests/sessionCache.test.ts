import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../src/db/pool.js';
import { createSession, currentUser, destroySession, evictSession } from '../src/api/auth.js';
import { setupSchema, teardown } from './helpers.js';

beforeAll(async () => { await setupSchema(); });
afterAll(async () => {
  await query("DELETE FROM users WHERE email = 'cache@cubehq.ai'");
  await teardown();
});

const req = (cookie: string) => ({ headers: { cookie }, ip: '127.0.0.1' }) as any;

/**
 * Opening the dashboard fires nine requests and every one of them resolved
 * the session against the database first, which is nine round trips spent on
 * a question whose answer cannot change while the page loads.
 */
describe('the session cache', () => {
  it('serves a repeat lookup and still reflects a sign-out immediately', async () => {
    const u = await query<{ id: string }>(
      `INSERT INTO users (email, name, role, status) VALUES ('cache@cubehq.ai','Cache','admin','active')
       ON CONFLICT (email) DO UPDATE SET status='active' RETURNING id`);
    const session = await createSession(Number(u[0]!.id), req(''));
    const cookie = `rq_session=${session.id}`;

    expect((await currentUser(req(cookie)))?.email).toBe('cache@cubehq.ai');
    // Second read may be served from cache; it must still be the same user.
    expect((await currentUser(req(cookie)))?.email).toBe('cache@cubehq.ai');

    // Deleting the row alone could leave a cached copy answering; sign-out
    // evicts, so the cookie stops working at once rather than when the
    // window lapses.
    await destroySession(req(cookie));
    expect(await currentUser(req(cookie))).toBeNull();
  });

  it('a row deleted behind the cache stops working once evicted', async () => {
    const u = await query<{ id: string }>("SELECT id FROM users WHERE email = 'cache@cubehq.ai'");
    const session = await createSession(Number(u[0]!.id), req(''));
    const cookie = `rq_session=${session.id}`;
    expect(await currentUser(req(cookie))).not.toBeNull();
    await query('DELETE FROM sessions WHERE id = $1', [session.id]);
    evictSession(session.id);
    expect(await currentUser(req(cookie))).toBeNull();
  });
});
