import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { isRoleAddress, isAutomatedLocal, BULK_LABELS } from './triage.js';

/** Google Calendar's subject format: the prefix AND an " @ " time. */
const CALENDAR_SUBJECT = /^(invitation|updated invitation|cancelled event|accepted|declined|tentative)\b.*\s@\s/i;

export interface RetriageResult {
  checked: number;
  filtered: number;
  dryRun: boolean;
  byReason: Record<string, number>;
  examples: { subject: string | null; from: string; reason: string }[];
}

/**
 * Re-applies the sender rules to items that were ingested before those rules
 * existed.
 *
 * `reconcile` recomputes whether a conversation was answered; it never asks
 * again whether the message deserved an item at all. So a filtering rule
 * added today leaves yesterday's queue untouched, which is how 160 copies of
 * "Final Hours of Our Biggest Sale" survived the fix that was meant to stop
 * them.
 *
 * Only ever closes items. A message that now looks like a newsletter becomes
 * no_reply_needed/filtered; nothing is reopened, because a human may have
 * closed it deliberately and this pass has no way to know.
 */
export async function retriageOpenItems(dryRun = false): Promise<RetriageResult> {
  // The latest inbound message per open item, with the labels Gmail gave any
  // copy of it. Headers are not retained, so the label is the bulk signal
  // available after the fact.
  const rows = await query<{
    item_id: string; subject: string | null; from_email: string;
    client_id: string | null; labels: string[];
  }>(
    `SELECT DISTINCT ON (i.id)
            i.id AS item_id, m.subject, m.from_email, i.client_id,
            COALESCE((SELECT array_agg(DISTINCT l)
                        FROM message_copies mc, unnest(mc.labels) AS l
                       WHERE mc.message_id = m.id), '{}') AS labels
       FROM items i
       JOIN messages m ON m.conversation_id = i.conversation_id AND m.direction = 'in'
      WHERE i.state = 'needs_reply' AND i.source = 'gmail'
      ORDER BY i.id, m.internal_date DESC`,
  );

  const byReason: Record<string, number> = {};
  const examples: RetriageResult['examples'] = [];
  const toClose: { id: string; reason: string }[] = [];

  for (const r of rows) {
    const local = r.from_email.split('@')[0] ?? '';

    // A no-reply address discards anything sent to it, whoever owns it.
    if (isAutomatedLocal(local)) {
      toClose.push({ id: r.item_id, reason: 'automated_sender' });
      byReason.automated_sender = (byReason.automated_sender ?? 0) + 1;
      if (examples.length < 10) examples.push({ subject: r.subject, from: r.from_email, reason: 'automated_sender' });
      continue;
    }

    // hasCalendarPart is not retained on the message, so an invite is
    // recognised after the fact by Google Calendar's own subject format,
    // which pairs the prefix with " @ " and a time. Both halves are required:
    // "Invitation: let's talk" from a person is not an invite.
    if (CALENDAR_SUBJECT.test(r.subject ?? '')) {
      toClose.push({ id: r.item_id, reason: 'calendar' });
      byReason.calendar = (byReason.calendar ?? 0) + 1;
      if (examples.length < 10) examples.push({ subject: r.subject, from: r.from_email, reason: 'calendar' });
      continue;
    }

    if (!isRoleAddress(local)) continue;
    const bulk = (r.labels ?? []).some((l) => BULK_LABELS.has(l));
    const isClient = r.client_id !== null;

    // A client needs both signals; anyone else is filtered on the role alone,
    // exactly as triage decides it at ingest.
    const reason = isClient ? (bulk ? 'client_marketing' : null) : 'role_address';
    if (!reason) continue;

    toClose.push({ id: r.item_id, reason });
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    if (examples.length < 10) examples.push({ subject: r.subject, from: r.from_email, reason });
  }

  if (!dryRun && toClose.length > 0) {
    await query(
      `UPDATE items SET state = 'no_reply_needed', reason = 'filtered',
              filter_reason = v.reason, state_since = now(), updated_at = now()
         FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::text[]) AS reason) v
        WHERE items.id = v.id`,
      [toClose.map((t) => Number(t.id)), toClose.map((t) => t.reason)],
    );
  }

  const result = { checked: rows.length, filtered: toClose.length, dryRun, byReason, examples };
  logger.info(result, dryRun ? 'retriage dry run' : 'retriage complete');
  return result;
}
