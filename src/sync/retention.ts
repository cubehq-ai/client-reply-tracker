import { query } from '../db/pool.js';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';

export interface RetentionResult { purged: number; olderThanDays: number }

/**
 * Drops stored body text past the retention window, keeping metadata so the
 * queues and metrics still work (SPEC 11).
 */
export async function purgeOldBodies(): Promise<RetentionResult> {
  const days = config.org.bodyRetentionDays;
  const rows = await query<{ id: string }>(
    `UPDATE messages SET body_text_trunc = NULL, snippet = NULL, body_purged_at = now()
      WHERE internal_date < now() - ($1 || ' days')::interval
        AND body_text_trunc IS NOT NULL
      RETURNING id`,
    [String(days)],
  );
  logger.info({ purged: rows.length, days }, 'body retention purge complete');
  return { purged: rows.length, olderThanDays: days };
}

export interface MailRetentionResult {
  conversations: number;
  messages: number;
  items: number;
  olderThanDays: number;
  dryRun: boolean;
}

/**
 * Deletes mail past the retention window outright, rather than blanking its
 * body and keeping the row.
 *
 * A conversation goes when its NEWEST message is older than the window. Age
 * is judged on the thread, not the message: a reply today keeps the whole
 * thread, because deleting the start of a live conversation and keeping the
 * end would leave an item nobody can read.
 *
 * Everything hangs off conversations by ON DELETE CASCADE -- messages, their
 * per-mailbox copies, attachments and the item -- so this one delete removes
 * the lot. That is the point: the bodies alone were 547MB, and blanking the
 * text while keeping body_html reclaimed almost none of it.
 *
 * This is not reversible from here. The mail itself is untouched in Gmail,
 * which is the real archive; what goes is this tool's copy.
 */
export async function purgeOldMail(dryRun = false): Promise<MailRetentionResult> {
  const days = config.org.mailRetentionDays;

  // Counted before the delete, and from the same predicate, so a dry run and
  // a real run cannot disagree about what is in scope.
  const scope = `
    SELECT c.id FROM conversations c
     WHERE c.global_key NOT LIKE 'slack:%'
       AND COALESCE(
             (SELECT max(m.internal_date) FROM messages m WHERE m.conversation_id = c.id),
             c.last_external_at
           ) < now() - ($1 || ' days')::interval`;

  const counts = await query<{ convs: string; msgs: string; items: string }>(
    `WITH doomed AS (${scope})
     SELECT (SELECT count(*) FROM doomed) AS convs,
            (SELECT count(*) FROM messages WHERE conversation_id IN (SELECT id FROM doomed)) AS msgs,
            (SELECT count(*) FROM items WHERE conversation_id IN (SELECT id FROM doomed)) AS items`,
    [String(days)],
  );
  const result: MailRetentionResult = {
    conversations: Number(counts[0]?.convs ?? 0),
    messages: Number(counts[0]?.msgs ?? 0),
    items: Number(counts[0]?.items ?? 0),
    olderThanDays: days,
    dryRun,
  };

  if (!dryRun && result.conversations > 0) {
    await query(`DELETE FROM conversations WHERE id IN (${scope})`, [String(days)]);
  }
  logger.info(result, dryRun ? 'mail retention dry run' : 'mail retention purge complete');
  return result;
}
