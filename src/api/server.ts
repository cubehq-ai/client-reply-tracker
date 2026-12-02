import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { getPool, one, query } from '../db/pool.js';
import { config, useRealGoogle } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { isEntrypoint } from '../lib/main.js';
import { loadOrgContext } from '../pipeline/context.js';
import { syncAllMailboxes } from '../sync/mailboxSync.js';
import { syncClients } from '../sync/clients.js';
import { discoverMailboxes } from '../sync/discovery.js';
import { reconcileOpenItems } from '../sync/reconcile.js';
import { handlePubSubPush } from '../sync/pubsub.js';
import { syncHealth } from './syncHealth.js';
import { modelStatus, trainLocalClassifier } from '../llm/localClassifier.js';
import { sendDailyDigests } from '../sync/digest.js';
import {
  acquireLock, ignoreItem, linkToClient, markNeedsReply, markNoReplyNeeded,
  reassignItem, releaseLock, undoIgnore,
  type IgnoreReason, type IgnoreScope,
} from './actions.js';
import {
  checkOAuthState, clearSessionCookie, createSession, currentUser, destroySession,
  exchangeGoogleCode, googleRedirectUri, googleSsoConfigured, HttpError, newOAuthState,
  requireRole, requireUser, setSessionCookie, userFromGoogle,
} from './auth.js';
import { draftReply, getMessageBody, getThread, sendReply } from './compose.js';
import { fetchAttachment } from './attachments.js';
import { clientOverview, inboxFacets, listQueue, queueCounts, teamOverview, type QueueFilters, type QueueName } from './queues.js';
import {
  getSlackThread, listSlackChannels, markSlackAnswered, slackStatus, updateSlackChannel,
} from './slackApi.js';
import {
  addClientDomain, addClientPattern, addMailbox, addMailboxesBulk, applyDomainSuggestions, createClient, createSavedView,
  createTeam, deleteSavedView, deleteTeam, listClientsDetailed, listMailboxes, listSavedViews,
  listTeams, removeClientDomain, removeClientPattern, removeMailbox, renameTeam, testClientPattern,
  unmatchedSenders, updateMailbox,
} from './settings.js';
import { applyRoster } from '../sync/roster.js';
import { dismissNewPerson, listAllUnwatched, listNewPeople, syncTeamsFromInternal } from '../sync/internalSync.js';
import { inspectInternalDb, testInternalDb } from '../sync/internalDb.js';
import { checkUnrespondedItems } from '../sync/hourly.js';
import { createRule, deleteRule, previewRule, reapplyRules, updateRule } from './rulesApi.js';
import { listMatchRules } from '../pipeline/rules.js';
import { resolveWebDist } from '../lib/webDist.js';

const here = dirname(fileURLToPath(import.meta.url));
const webDist = resolveWebDist(here);

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    logger.error({ err }, 'unhandled route error');
    return reply.code(500).send({ error: 'internal error' });
  });

  app.get('/api/health', async () => {
    // Timed separately from everything else. A page that feels slow is
    // usually the distance to the database rather than the work done in it,
    // and guessing at that from outside the container cannot tell the two
    // apart: dbPingMs is one round trip and nothing else.
    const pingStart = Date.now();
    await one<{ ok: number }>('SELECT 1 AS ok');
    const dbPingMs = Date.now() - pingStart;

    const syncStart = Date.now();
    const [db, sync] = await Promise.all([one<{ ok: number }>('SELECT 1 AS ok'), syncHealth()]);
    const syncHealthMs = Date.now() - syncStart;

    const p = getPool();
    return {
      ok: db?.ok === 1,
      timing: {
        dbPingMs,
        syncHealthMs,
        pool: { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount },
      },
      sync,
      googleBackend: useRealGoogle() ? 'real' : 'fake',
      sendEnabled: config.safety.sendEnabled,
      gmailWriteEnabled: config.safety.gmailWriteEnabled,
      classifier: config.classifier.apiKey ? 'anthropic' : 'heuristic',
      pubsub: config.pubsub.topic ? 'configured' : 'polling-only',
    };
  });

  // ---------- auth ----------

  app.post('/api/auth/logout', async (req, reply) => {
    await destroySession(req);
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    const user = await currentUser(req);
    return { user, googleSso: googleSsoConfigured() };
  });

  app.get('/api/auth/google', async (_req, reply) => {
    if (!googleSsoConfigured()) {
      return reply.code(503).send({
        error: 'Google sign-in is not configured yet',
        hint: 'Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET, then restart the server.',
      });
    }
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID!,
      redirect_uri: googleRedirectUri(),
      response_type: 'code',
      scope: 'openid email profile',
      state: newOAuthState(reply),
      prompt: 'select_account',
    });
    // hd only hints at the account chooser; the callback still checks the
    // verified domain itself, because a hint is not an authorisation.
    const hd = config.org.domains[0];
    if (hd) params.set('hd', hd);
    return reply.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
  });

  /**
   * Google sends the user back here with a one-time code. Everything in this
   * request arrived via the browser, so the code is exchanged server-side and
   * the resulting ID token is signature-verified before any session exists.
   * Failures go back to the login page with a short reason rather than a JSON
   * error, since the person is looking at a browser, not an API client.
   */
  app.get('/api/auth/google/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string };
    const back = (reason: string) => reply.redirect(`/?sso_error=${encodeURIComponent(reason)}`);

    if (!googleSsoConfigured()) return back('Google sign-in is not configured');
    if (q.error) return back(q.error);
    if (!q.code) return back('google did not return a code');
    if (!checkOAuthState(req, reply, q.state)) return back('sign-in expired, please try again');

    try {
      const identity = await exchangeGoogleCode(q.code);
      const user = await userFromGoogle(identity);
      const session = await createSession(user.id, req);
      setSessionCookie(reply, session.id, session.expiresAt);
      logger.info({ email: user.email }, 'signed in with google');
      return reply.redirect('/');
    } catch (err: any) {
      // An expected refusal (wrong domain, suspended) is not server noise.
      if (err instanceof HttpError) return back(err.message);
      logger.error({ err }, 'google sign-in failed');
      return back('google sign-in failed');
    }
  });

  // ---------- queues ----------
  app.get('/api/counts', async (req) => {
    const user = await requireUser(req);
    const view = (req.query as any)?.view as QueueFilters['view'];
    return queueCounts(user, view ?? 'all');
  });

  /** Comma-separated query params, since every list filter is multi-select. */
  const ids = (v?: string): number[] | undefined =>
    v ? v.split(',').map(Number).filter(Number.isFinite) : undefined;
  const strs = (v?: string): any[] | undefined =>
    v ? v.split(',').filter(Boolean) : undefined;

  function parseFilters(q: Record<string, string>): QueueFilters {
    return {
      clientIds: ids(q.clientIds ?? q.clientId),
      ownerUserIds: ids(q.ownerUserIds ?? q.ownerUserId),
      teamIds: ids(q.teamIds ?? q.teamId),
      mailbox: q.mailbox,
      waitHours: q.waitHours ? Math.max(0, Math.min(8760, Number(q.waitHours))) : undefined,
      waitOp: q.waitOp === 'lt' ? 'lt' : 'gt',
      reasons: strs(q.reasons),
      intent: q.intent,
      view: (q.view as QueueFilters['view']) ?? 'all',
      search: q.search,
      source: (q.source as QueueFilters['source']) ?? undefined,
      status: q.status ? q.status.split(',').filter(Boolean) : undefined,
      unmatched: q.unmatched === 'true',
      lowConfidence: q.lowConfidence === 'true',
      muted: q.muted === 'true',
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined,
    };
  }

  app.get('/api/queues/:name', async (req) => {
    const user = await requireUser(req);
    const name = (req.params as any).name as QueueName;
    return listQueue(user, name, parseFilters(req.query as Record<string, string>));
  });

  // Three tabs: needs_reply, no_reply_needed, and all (their union).
  app.get('/api/inbox', async (req) => {
    const user = await requireUser(req);
    const q = req.query as Record<string, string>;
    const filters = parseFilters(q);
    const tab = (q.tab === 'no_reply_needed' || q.tab === 'all' ? q.tab : 'needs_reply') as QueueName;
    const [list, facets] = await Promise.all([
      listQueue(user, tab, filters),
      inboxFacets(user, filters, tab),
    ]);
    return { ...list, facets };
  });

  app.get('/api/teams', async (req) => {
    const user = await requireUser(req);
    const view = (req.query as any)?.view as QueueFilters['view'];
    return { teams: await teamOverview(user, view ?? 'all') };
  });

  // ---------- saved views ----------
  app.get('/api/saved-views', async (req) => ({ views: await listSavedViews(await requireUser(req)) }));
  app.post('/api/saved-views', async (req) => {
    const user = await requireUser(req);
    const body = z.object({ name: z.string(), filters: z.record(z.string(), z.any()), shared: z.boolean().optional() }).parse(req.body);
    return createSavedView(user, body.name, body.filters, body.shared ?? false);
  });
  app.delete('/api/saved-views/:id', async (req) => {
    await deleteSavedView(await requireUser(req), Number((req.params as any).id));
    return { ok: true };
  });

  app.get('/api/clients', async (req) => {
    const user = await requireUser(req);
    const view = (req.query as any)?.view as QueueFilters['view'];
    return { clients: await clientOverview(user, view ?? 'all') };
  });

  app.get('/api/users', async (req) => {
    await requireUser(req);
    return { users: await query("SELECT id, email, name, role FROM users WHERE status = 'active' ORDER BY email") };
  });

  /**
   * The four lists the dashboard needs before it can draw anything, in one
   * request.
   *
   * Clients, teams, users and saved views were four separate calls on every
   * page load. Each owed a session lookup and its own query against a
   * database 176ms away, and none of them changes while someone reads their
   * inbox. Fetched together they cost one round trip's worth of waiting
   * instead of four, because the queries run concurrently inside it.
   */
  app.get('/api/bootstrap', async (req) => {
    const user = await requireUser(req);
    const view = ((req.query as any)?.view as QueueFilters['view']) ?? 'all';
    const [clients, teams, users, views] = await Promise.all([
      clientOverview(user, view),
      teamOverview(user, view),
      query("SELECT id, email, name, role FROM users WHERE status = 'active' ORDER BY email"),
      listSavedViews(user),
    ]);
    return { clients, teams, users, views };
  });

  // ---------- one item ----------
  app.get('/api/items/:id/thread', async (req) => {
    const user = await requireUser(req);
    const id = Number((req.params as any).id);
    const refresh = (req.query as any)?.refresh !== 'false';
    return getThread(user, id, { refresh });
  });

  app.get('/api/attachments/:id', async (req, reply) => {
    const user = await requireUser(req);
    const file = await fetchAttachment(user, Number((req.params as any).id));
    const inline = (req.query as any)?.inline === 'true';
    return reply
      .header('Content-Type', file.mimeType)
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${file.filename.replace(/"/g, '')}"`)
      // The bytes are a client's file; never let a shared cache hold them.
      .header('Cache-Control', 'private, max-age=300')
      .send(file.bytes);
  });

  // ---- Slack ----
  app.get('/api/slack/status', async (req) => {
    await requireUser(req);
    return slackStatus();
  });

  app.get('/api/slack/channels', async (req) => {
    await requireUser(req);
    return { channels: await listSlackChannels() };
  });

  app.patch('/api/slack/channels/:id', async (req) => {
    const user = await requireUser(req);
    const body = (req.body ?? {}) as { clientId?: number | null; watched?: boolean };
    return updateSlackChannel(user, String((req.params as any).id), body);
  });

  app.get('/api/items/:id/messages/:messageId/body', async (req) => {
    const user = await requireUser(req);
    const messageId = Number((req.params as any).messageId);
    if (!Number.isFinite(messageId)) throw new HttpError(400, 'bad message id');
    return getMessageBody(user, itemId(req), messageId);
  });

  app.get('/api/items/:id/slack-thread', async (req) => {
    await requireUser(req);
    return getSlackThread(itemId(req));
  });

  app.post('/api/items/:id/slack-answered', async (req) => {
    const user = await requireUser(req);
    const body = (req.body ?? {}) as { ts?: string | null };
    return markSlackAnswered(user, itemId(req), body.ts ?? null);
  });


  app.get('/api/items/:id/events', async (req) => {
    await requireUser(req);
    const id = Number((req.params as any).id);
    return { events: await query('SELECT * FROM item_events WHERE item_id = $1 ORDER BY created_at DESC LIMIT 100', [id]) };
  });

  const itemId = (req: any): number => Number(req.params.id);

  app.post('/api/items/:id/ignore', async (req) => {
    const user = await requireUser(req);
    const body = z.object({
      reason: z.enum(['not_needed', 'spam', 'not_a_client', 'other']),
      scope: z.enum(['message', 'thread', 'sender', 'domain']).default('message'),
    }).parse(req.body);
    return ignoreItem(user, itemId(req), body.reason as IgnoreReason, body.scope as IgnoreScope);
  });

  app.post('/api/items/:id/undo-ignore', async (req) => undoIgnore(await requireUser(req), itemId(req)));

  app.post('/api/items/:id/needs-reply', async (req) => markNeedsReply(await requireUser(req), itemId(req)));
  app.post('/api/items/:id/no-reply-needed', async (req) => markNoReplyNeeded(await requireUser(req), itemId(req)));

  app.post('/api/items/:id/link-client', async (req) => {
    const user = await requireUser(req);
    const body = z.object({ clientId: z.number(), mode: z.enum(['email', 'domain']) }).parse(req.body);
    return linkToClient(user, itemId(req), body.clientId, body.mode);
  });

  app.post('/api/items/:id/lock', async (req) => acquireLock(await requireUser(req), itemId(req)));
  app.post('/api/items/:id/unlock', async (req) => {
    await releaseLock(await requireUser(req), itemId(req));
    return { ok: true };
  });

  app.post('/api/items/:id/draft', async (req) => draftReply(await requireUser(req), itemId(req)));

  app.post('/api/items/:id/send', async (req) => {
    const user = await requireUser(req);
    const body = z.object({
      sendAs: z.string().email().optional(),
      replyToMessageId: z.number().optional(),
      to: z.array(z.string().email()).min(1),
      cc: z.array(z.string().email()).optional(),
      bcc: z.array(z.string().email()).optional(),
      subject: z.string(),
      body: z.string(),
      force: z.boolean().optional(),
      saveAsDraft: z.boolean().optional(),
    }).parse(req.body);
    return sendReply(user, { itemId: itemId(req), ...body });
  });

  // ---------- admin ----------
  app.get('/api/admin/overview', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    const [mailboxes, domains, rules, exclusions, jobs] = await Promise.all([
      query('SELECT email, status, kind, last_synced_at, last_history_id, watch_expiration, last_error FROM mailboxes ORDER BY email'),
      query('SELECT domain, is_group FROM org_domains ORDER BY domain'),
      query('SELECT id, type, value, created_by, created_at FROM rules ORDER BY created_at DESC'),
      query('SELECT id, kind, value, reason FROM exclusions ORDER BY kind, value'),
      query('SELECT job, started_at, finished_at, ok, detail FROM job_runs ORDER BY started_at DESC LIMIT 20'),
    ]);
    return { mailboxes, domains, rules, exclusions, jobs, config: {
      sendEnabled: config.safety.sendEnabled,
      gmailWriteEnabled: config.safety.gmailWriteEnabled,
      backend: useRealGoogle() ? 'real' : 'fake',
      classifier: config.classifier.apiKey ? 'anthropic' : 'heuristic',
      backfillDays: config.org.backfillDays,
      slaHours: config.sla.defaultHours,
    } };
  });

  app.post('/api/admin/org-domains', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    const body = z.object({ domain: z.string().min(3), isGroup: z.boolean().default(false) }).parse(req.body);
    await query('INSERT INTO org_domains (domain, is_group) VALUES ($1,$2) ON CONFLICT (domain) DO UPDATE SET is_group = EXCLUDED.is_group', [
      body.domain.toLowerCase(), body.isGroup,
    ]);
    return { ok: true };
  });

  app.delete('/api/admin/rules/:ruleId', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    await query('DELETE FROM rules WHERE id = $1', [Number((req.params as any).ruleId)]);
    return { ok: true };
  });

  app.post('/api/admin/rules', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    const body = z.object({
      type: z.enum(['block_sender', 'block_domain', 'allow_sender']),
      value: z.string().min(3),
    }).parse(req.body);
    await query(
      `INSERT INTO rules (type, value, created_by, scope) VALUES ($1,$2,$3,'org')
       ON CONFLICT (type, value, scope, created_by) DO NOTHING`,
      [body.type, body.value.toLowerCase(), user.email],
    );
    return { ok: true };
  });

  app.post('/api/admin/exclusions', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    const body = z.object({ kind: z.enum(['mailbox', 'label']), value: z.string().min(1), reason: z.string().optional() }).parse(req.body);
    await query('INSERT INTO exclusions (kind, value, reason, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (kind, value) DO NOTHING', [
      body.kind, body.kind === 'label' ? body.value.toUpperCase() : body.value.toLowerCase(), body.reason ?? null, user.email,
    ]);
    return { ok: true };
  });

  for (const [path, fn] of [
    ['sync', syncAllMailboxes],
    ['sync-clients', () => syncClients()],
    ['discover', discoverMailboxes],
    ['reconcile', reconcileOpenItems],
    ['train-classifier', trainLocalClassifier],
    ['digests', sendDailyDigests],
  ] as const) {
    app.post(`/api/admin/${path}`, async (req) => {
      const user = await requireUser(req);
      requireRole(user, ['admin']);
      const started = Date.now();
      const result = await fn();
      await query('INSERT INTO job_runs (job, finished_at, ok, detail) VALUES ($1, now(), true, $2)', [
        `manual:${path}`, JSON.stringify({ ms: Date.now() - started }),
      ]);
      return result as object;
    });
  }

  app.get('/api/admin/classifier', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    return modelStatus();
  });

  app.get('/api/admin/context', async (req) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    const ctx = await loadOrgContext();
    return {
      orgDomains: [...ctx.orgDomains],
      groupAddresses: [...ctx.groupAddresses],
      excludedMailboxes: [...ctx.excludedMailboxes],
      excludedLabels: [...ctx.excludedLabels],
      clientDomains: ctx.clients.byDomain.size,
      clientContacts: ctx.clients.byEmail.size,
    };
  });

  // ---------- settings: mailboxes, teams, clients ----------
  const adminOnly = async (req: any) => {
    const user = await requireUser(req);
    requireRole(user, ['admin']);
    return user;
  };

  app.get('/api/settings/mailboxes', async (req) => {
    await requireUser(req);
    return { mailboxes: await listMailboxes(), teams: await listTeams() };
  });

  app.post('/api/settings/mailboxes', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({
      email: z.string().optional(),
      emails: z.array(z.string()).optional(),
      team: z.string().nullable().optional(),
      kind: z.enum(['user', 'shared']).optional(),
      role: z.enum(['member', 'manager', 'admin']).optional(),
    }).parse(req.body);

    if (body.emails?.length) return addMailboxesBulk(user, body.emails, body.team ?? null);
    if (!body.email) throw new HttpError(400, 'email or emails is required');
    return addMailbox(user, { email: body.email, team: body.team ?? null, kind: body.kind, role: body.role });
  });

  app.patch('/api/settings/mailboxes/:id', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({
      team: z.string().nullable().optional(),
      status: z.enum(['active', 'paused', 'excluded']).optional(),
      kind: z.enum(['user', 'shared']).optional(),
    }).parse(req.body);
    await updateMailbox(user, Number((req.params as any).id), body);
    return { ok: true };
  });

  app.delete('/api/settings/mailboxes/:id', async (req) => {
    const user = await adminOnly(req);
    return removeMailbox(user, Number((req.params as any).id));
  });

  app.get('/api/settings/new-people', async (req) => {
    await adminOnly(req);
    const all = (req.query as any)?.all === 'true';
    try {
      return { people: all ? await listAllUnwatched() : await listNewPeople() };
    } catch (err) {
      // No internal dashboard configured, or unreachable: not an error here.
      return { people: [], error: String(err) };
    }
  });

  app.post('/api/settings/new-people/dismiss', async (req) => {
    await adminOnly(req);
    const body = z.object({ email: z.string().email() }).parse(req.body);
    await dismissNewPerson(body.email);
    return { ok: true };
  });

  app.post('/api/settings/sync-teams', async (req) => {
    await adminOnly(req);
    return syncTeamsFromInternal();
  });

  app.post('/api/settings/roster', async (req) => {
    await adminOnly(req);
    return applyRoster();
  });

  app.get('/api/settings/teams', async (req) => {
    await requireUser(req);
    return { teams: await listTeams() };
  });

  app.post('/api/settings/teams', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({ name: z.string() }).parse(req.body);
    return createTeam(user, body.name);
  });

  app.patch('/api/settings/teams/:id', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({ name: z.string() }).parse(req.body);
    await renameTeam(user, Number((req.params as any).id), body.name);
    return { ok: true };
  });

  app.delete('/api/settings/teams/:id', async (req) => {
    const user = await adminOnly(req);
    await deleteTeam(user, Number((req.params as any).id));
    return { ok: true };
  });

  app.get('/api/settings/clients', async (req) => {
    await requireUser(req);
    return { clients: await listClientsDetailed(), unmatched: await unmatchedSenders() };
  });

  app.post('/api/settings/clients', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({
      name: z.string(),
      tier: z.string().nullable().optional(),
      domains: z.array(z.string()).optional(),
      contacts: z.array(z.string()).optional(),
      accountManagerEmail: z.string().nullable().optional(),
    }).parse(req.body);
    return createClient(user, body);
  });

  app.post('/api/settings/clients/:id/domains', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({ domain: z.string() }).parse(req.body);
    await addClientDomain(user, Number((req.params as any).id), body.domain);
    return { ok: true };
  });

  app.delete('/api/settings/client-domains/:id', async (req) => {
    const user = await adminOnly(req);
    await removeClientDomain(user, Number((req.params as any).id));
    return { ok: true };
  });

  app.post('/api/settings/clients/:id/patterns', async (req) => {
    const user = await adminOnly(req);
    const body = z.object({ pattern: z.string(), priority: z.number().optional(), note: z.string().optional() }).parse(req.body);
    await addClientPattern(user, Number((req.params as any).id), body.pattern, body.priority, body.note);
    return { ok: true };
  });

  app.delete('/api/settings/client-patterns/:id', async (req) => {
    const user = await adminOnly(req);
    await removeClientPattern(user, Number((req.params as any).id));
    return { ok: true };
  });

  app.post('/api/settings/apply-suggestions', async (req) => {
    const user = await adminOnly(req);
    return applyDomainSuggestions(user);
  });

  // ---------- matching rules ----------
  const ruleBody = z.object({
    name: z.string(),
    field: z.enum(['from_email', 'from_domain', 'subject', 'body', 'to_email', 'any_recipient', 'header']),
    headerName: z.string().nullable().optional(),
    op: z.enum(['regex', 'contains', 'equals', 'ends_with']).default('regex'),
    pattern: z.string(),
    action: z.enum(['assign_client', 'ignore', 'allow', 'set_priority']),
    clientId: z.number().nullable().optional(),
    filterReason: z.string().nullable().optional(),
    priorityValue: z.enum(['high', 'normal', 'low']).nullable().optional(),
    priority: z.number().optional(),
    enabled: z.boolean().optional(),
    note: z.string().nullable().optional(),
  });

  app.get('/api/settings/rules', async (req) => {
    await requireUser(req);
    return { rules: await listMatchRules() };
  });

  app.post('/api/settings/rules', async (req) => createRule(await adminOnly(req), ruleBody.parse(req.body)));

  app.patch('/api/settings/rules/:id', async (req) => {
    const user = await adminOnly(req);
    await updateRule(user, Number((req.params as any).id), ruleBody.partial().parse(req.body));
    return { ok: true };
  });

  app.delete('/api/settings/rules/:id', async (req) => {
    await deleteRule(await adminOnly(req), Number((req.params as any).id));
    return { ok: true };
  });

  app.post('/api/settings/rules/preview', async (req) => {
    await requireUser(req);
    return previewRule(ruleBody.partial({ name: true }).parse({ name: 'preview', ...(req.body as object) }) as any);
  });

  app.post('/api/settings/rules/reapply', async (req) => reapplyRules(await adminOnly(req)));

  app.post('/api/settings/test-pattern', async (req) => {
    await requireUser(req);
    const body = z.object({ pattern: z.string() }).parse(req.body);
    return testClientPattern(body.pattern);
  });

  app.get('/api/settings/internal-db', async (req) => {
    await adminOnly(req);
    return testInternalDb();
  });

  app.post('/api/settings/internal-db/inspect', async (req) => {
    await adminOnly(req);
    return inspectInternalDb();
  });

  app.post('/api/admin/hourly-status', async (req) => {
    await adminOnly(req);
    return checkUnrespondedItems();
  });

  // ---------- Gmail push (SPEC 3.2) ----------
  app.post('/pubsub/push', async (req, reply) => {
    const token = (req.query as any)?.token;
    if (config.pubsub.verificationToken && token !== config.pubsub.verificationToken) {
      return reply.code(401).send({ error: 'bad verification token' });
    }
    const result = await handlePubSubPush(req.body as any);
    // Always 200: a non-2xx makes Pub/Sub redeliver forever.
    return reply.code(200).send(result);
  });

  // ---------- static SPA ----------
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/pubsub')) {
        return reply.code(404).send({ error: 'not found' });
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply.type('text/html').send('<h1>ReplyQueue API</h1><p>The dashboard is not built yet. Run <code>npm run build:web</code>.</p>'),
    );
  }

  return app;
}

if (isEntrypoint(import.meta.url)) {
  const app = await buildServer();
  app.listen({ port: config.server.port, host: '0.0.0.0' })
    .then(() => logger.info({ url: `http://localhost:${config.server.port}` }, 'ReplyQueue API listening'))
    .catch((err) => {
      logger.error({ err }, 'failed to start server');
      process.exit(1);
    });
}
