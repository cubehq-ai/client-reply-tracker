import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../src/db/pool.js';
import { pruneRemovedClients } from '../src/sync/pruneClients.js';
import { setSlackClient } from '../src/slack/index.js';
import { setupSchema, teardown } from './helpers.js';

beforeAll(async () => { await setupSchema(); });
afterAll(async () => {
  await query("DELETE FROM clients WHERE external_id LIKE 'prunetest:%'");
  await teardown();
  setSlackClient(null);
});

const source = (ids: string[]) => ({
  listClients: async () => ids.map((id) => ({
    externalId: id, name: id, tier: null, domains: [], contacts: [],
    accountManagerEmail: null, slaHours: null,
  })),
}) as any;

async function seed(ids: string[]) {
  await query("DELETE FROM clients WHERE external_id LIKE 'prunetest:%'");
  for (const id of ids) {
    await query('INSERT INTO clients (external_id, name) VALUES ($1,$2)', [id, id]);
  }
}

/** The fixtures ship clients of their own, and the guard counts every row,
 *  so a source that is meant to look healthy has to list them too. */
async function otherIds(): Promise<string[]> {
  const rows = await query<{ external_id: string }>(
    "SELECT external_id FROM clients WHERE external_id IS NOT NULL AND external_id NOT LIKE 'prunetest:%'");
  return rows.map((r) => r.external_id);
}

/**
 * sync-clients returned `clients: 0` every hour for a month because the
 * source credential was unset. A prune that trusted that answer would read
 * it as "every client was removed" and delete the entire queue.
 */
describe('pruning clients the source no longer lists', () => {
  it('refuses to delete anything when the source returns nothing', async () => {
    await seed(['prunetest:a', 'prunetest:b']);
    const r = await pruneRemovedClients(false, source([]) as any).catch((e) => e);
    expect(r.abortedBecause).toMatch(/returned no clients/);
    expect(r.removed).toHaveLength(0);
    const left = await query("SELECT id FROM clients WHERE external_id LIKE 'prunetest:%'");
    expect(left.length).toBe(2);
  });

  it('refuses when too much of the list went missing at once', async () => {
    await seed(['prunetest:a', 'prunetest:b', 'prunetest:c', 'prunetest:d']);
    // Only one of the four still listed: far past the 10% limit.
    const r = await pruneRemovedClients(false, source(['prunetest:a']) as any);
    expect(r.abortedBecause).toMatch(/over the/);
    const left = await query("SELECT id FROM clients WHERE external_id LIKE 'prunetest:%'");
    expect(left.length).toBe(4);
  });

  it('a dry run reports what would go without deleting it', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `prunetest:${i}`);
    await seed(ids);
    const r = await pruneRemovedClients(true, source([...await otherIds(), ...ids.slice(0, 19)]) as any);
    expect(r.abortedBecause).toBeNull();
    expect(r.removed.map((x) => x.externalId)).toEqual(['prunetest:19']);
    const left = await query("SELECT id FROM clients WHERE external_id LIKE 'prunetest:%'");
    expect(left.length).toBe(20);
  });

  it('deletes a client within the limit, and its mail with it', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `prunetest:${i}`);
    await seed(ids);
    const gone = await query<{ id: string }>(
      "SELECT id FROM clients WHERE external_id = 'prunetest:19'");
    const clientId = Number(gone[0]!.id);
    await query(
      `INSERT INTO conversations (global_key, subject, client_id, first_external_at, last_external_at)
       VALUES ('prunetest:conv','gone', $1, now(), now())`, [clientId]);

    const r = await pruneRemovedClients(false, source([...await otherIds(), ...ids.slice(0, 19)]) as any);
    expect(r.abortedBecause).toBeNull();
    expect(r.conversationsDeleted).toBe(1);
    const convs = await query("SELECT id FROM conversations WHERE global_key = 'prunetest:conv'");
    expect(convs.length).toBe(0);
    const left = await query("SELECT id FROM clients WHERE external_id = 'prunetest:19'");
    expect(left.length).toBe(0);
  });
});
