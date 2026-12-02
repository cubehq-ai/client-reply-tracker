import { query, tx } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { getClientSource } from './clients.js';
import { invalidateOrgContext } from '../pipeline/context.js';

export interface PruneResult {
  sourceClients: number;
  localClients: number;
  removed: { externalId: string; name: string; conversations: number }[];
  conversationsDeleted: number;
  dryRun: boolean;
  /** Set when the pass refused to delete anything, with the reason. */
  abortedBecause: string | null;
}

/**
 * How much of the client list may disappear in one pass before this refuses
 * to act. A real week of churn moves a few percent; a third of the list
 * vanishing means the source answered badly, not that the agency lost 60
 * clients overnight.
 */
const MAX_REMOVED_FRACTION = Number(process.env.CLIENT_PRUNE_MAX_FRACTION ?? '0.1');

/**
 * Deletes clients that no longer exist in the internal dashboard, and the
 * mail belonging to them.
 *
 * The guard matters more than the deletion. `sync-clients` has been returning
 * `clients: 0` every hour for a month because INTERNAL_MONGO_URL is unset,
 * and an unguarded "delete what the source no longer lists" would have read
 * that empty answer as "every client is gone" and taken the whole queue with
 * it. An empty or suspiciously short source list aborts instead.
 *
 * conversations.client_id is ON DELETE SET NULL, so dropping the client row
 * alone would orphan its mail rather than remove it. The conversations are
 * deleted explicitly, which cascades to messages, copies and items.
 */
export async function pruneRemovedClients(
  dryRun = false,
  source = getClientSource(),
): Promise<PruneResult> {
  const records = await source.listClients();
  const sourceIds = new Set(records.map((r) => r.externalId));

  const local = await query<{ id: string; external_id: string; name: string }>(
    'SELECT id, external_id, name FROM clients WHERE external_id IS NOT NULL',
  );

  const base: PruneResult = {
    sourceClients: records.length,
    localClients: local.length,
    removed: [],
    conversationsDeleted: 0,
    dryRun,
    abortedBecause: null,
  };

  // An empty source is never a reason to delete anything.
  if (records.length === 0) {
    const why = 'the client source returned no clients; refusing to treat that as "every client was removed"';
    logger.error({ ...base, abortedBecause: why }, 'client prune aborted');
    return { ...base, abortedBecause: why };
  }

  const missing = local.filter((c) => !sourceIds.has(c.external_id));
  const fraction = local.length === 0 ? 0 : missing.length / local.length;
  if (fraction > MAX_REMOVED_FRACTION) {
    const why = `${missing.length} of ${local.length} clients (${(fraction * 100).toFixed(1)}%) are missing from the source, over the ${(MAX_REMOVED_FRACTION * 100).toFixed(0)}% limit; refusing to delete`;
    logger.error({ ...base, abortedBecause: why }, 'client prune aborted');
    return { ...base, abortedBecause: why };
  }

  for (const c of missing) {
    const convs = await query<{ n: string }>(
      'SELECT count(*) AS n FROM conversations WHERE client_id = $1', [Number(c.id)],
    );
    const n = Number(convs[0]?.n ?? 0);
    base.removed.push({ externalId: c.external_id, name: c.name, conversations: n });
    base.conversationsDeleted += n;

    if (dryRun) continue;
    await tx(async (t) => {
      // Explicit: the FK is SET NULL, so this is what removes the mail.
      await t.query('DELETE FROM conversations WHERE client_id = $1', [Number(c.id)]);
      // Domains and contacts cascade from the client row itself.
      await t.query('DELETE FROM clients WHERE id = $1', [Number(c.id)]);
    });
  }

  if (!dryRun && base.removed.length > 0) invalidateOrgContext();
  logger.info(base, dryRun ? 'client prune dry run' : 'client prune complete');
  return base;
}
