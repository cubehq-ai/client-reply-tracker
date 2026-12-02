import { closePool, query } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { isEntrypoint } from './lib/main.js';
import { logger } from './lib/logger.js';
import { discoverMailboxes } from './sync/discovery.js';
import { syncAllMailboxes } from './sync/mailboxSync.js';
import { syncClients } from './sync/clients.js';
import { seedReferenceData } from './sync/seed.js';
import { reconcileOpenItems } from './sync/reconcile.js';
import { retriageOpenItems } from './pipeline/retriage.js';
import { pruneRemovedClients } from './sync/pruneClients.js';
import { renewWatches } from './sync/watch.js';
import { purgeOldBodies, purgeOldMail } from './sync/retention.js';
import { sendDailyDigests, sendImmediateAlerts } from './sync/digest.js';
import { modelStatus, trainLocalClassifier } from './llm/localClassifier.js';
import { applyRoster } from './sync/roster.js';
import { inspectInternalDb, testInternalDb } from './sync/internalDb.js';
import { checkInternalDbReadOnly } from './sync/internalDbGuard.js';
import { checkGoogleAccess } from './sync/googleCheck.js';
import { checkMongoCredential, inspectInternalMongo } from './sync/internalMongo.js';
import { buildClientRecords, markChurnedClients, syncTeamsFromInternal } from './sync/internalSync.js';
import { checkUnrespondedItems } from './sync/hourly.js';
import { backfillContacts, contactStats } from './pipeline/contacted.js';
import { backfillHtml } from './sync/backfillHtml.js';
import { loadOrgContext } from './pipeline/context.js';

const commands: Record<string, () => Promise<unknown>> = {
  migrate: () => migrate(),
  /**
   * End every session for one person, without a shell into the database.
   *
   *   npm run cli sign-out -- someone@cubehq.ai
   *
   * Sign-in is Google SSO, so revoking access means removing or suspending
   * the Workspace account; this is how you cut the existing sessions short
   * rather than waiting out the 14-day cookie.
   */
  'sign-out': async () => {
    const email = process.argv[3];
    if (!email) throw new Error('usage: sign-out <email>');
    const rows = await query<{ id: string }>(
      'DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE lower(email) = lower($1)) RETURNING id',
      [email],
    );
    return { email, sessionsEnded: rows.length };
  },
  seed: async () => {
    await seedReferenceData();
    await discoverMailboxes();
    return syncClients();
  },
  discover: () => discoverMailboxes(),
  'sync-clients': () => syncClients(),
  sync: () => syncAllMailboxes(),
  reconcile: () => reconcileOpenItems(),
  /**
   * Re-apply the sender rules to items ingested before those rules existed.
   *
   *   npm run cli retriage -- --dry    (count only, changes nothing)
   *   npm run cli retriage
   *
   * reconcile asks whether a conversation was answered, never whether it
   * deserved an item, so a new filter leaves the existing queue untouched.
   */
  retriage: () => retriageOpenItems(process.argv.includes('--dry')),
  'renew-watches': () => renewWatches(),
  'purge-bodies': () => purgeOldBodies(),
  /**
   * Delete mail past MAIL_RETENTION_DAYS, threads and items with it.
   *
   *   npm run cli purge-mail -- --dry
   *   npm run cli purge-mail
   */
  'purge-mail': () => purgeOldMail(process.argv.includes('--dry')),
  digests: () => sendDailyDigests(),
  alerts: () => sendImmediateAlerts(),
  'train-classifier': () => trainLocalClassifier(),
  'classifier-status': () => modelStatus(),
  roster: () => applyRoster(),
  'inspect-internal-db': () => inspectInternalDb(),
  'test-internal-db': () => testInternalDb(),
  'check-internal-db-readonly': () => checkInternalDbReadOnly(),
  'check-google': async () => {
    const rows = await query<{ email: string }>("SELECT email FROM mailboxes WHERE status = 'active' ORDER BY email LIMIT 3");
    return checkGoogleAccess(rows.map((r) => r.email));
  },
  'inspect-internal-mongo': () => inspectInternalMongo(),
  'check-mongo-credential': () => checkMongoCredential(),
  'preview-internal-clients': async () => (await buildClientRecords()).stats,
  'sync-teams': () => syncTeamsFromInternal(),
  'sync-churned': () => markChurnedClients(),
  /**
   * Delete clients the internal dashboard no longer lists, and their mail.
   *
   *   npm run cli prune-clients -- --dry
   *   npm run cli prune-clients
   *
   * Aborts rather than deleting when the source returns nothing or when too
   * much of the list is missing at once.
   */
  'prune-clients': () => pruneRemovedClients(process.argv.includes('--dry')),
  'hourly-status': () => checkUnrespondedItems(),
  'backfill-contacts': async () => backfillContacts((await loadOrgContext()).orgDomains),
  'contact-stats': () => contactStats(),
  'backfill-html': () => backfillHtml(),
  bootstrap: async () => {
    await migrate();
    await seedReferenceData();
    await discoverMailboxes();
    await syncClients();
    return syncAllMailboxes();
  },
  status: async () => {
    const [states, mailboxes, clients] = await Promise.all([
      query('SELECT state, count(*)::int AS n FROM items GROUP BY state ORDER BY n DESC'),
      query('SELECT email, status, last_synced_at IS NOT NULL AS synced FROM mailboxes ORDER BY email'),
      query('SELECT c.name, count(i.id)::int AS open FROM clients c LEFT JOIN items i ON i.client_id = c.id AND i.state = \'needs_reply\' GROUP BY c.name ORDER BY open DESC'),
    ]);
    return { states, mailboxes, clients };
  },
};

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'status';
  const fn = commands[cmd];
  if (!fn) {
    console.error(`unknown command: ${cmd}\navailable: ${Object.keys(commands).join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const result = await fn();
  console.log(JSON.stringify(result, null, 2));
}

if (isEntrypoint(import.meta.url)) {
  main()
    .catch((err) => {
      logger.error({ err }, 'cli failed');
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
