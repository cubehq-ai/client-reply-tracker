import { closePool, query } from '../src/db/pool.js';
import { inboxFacets, listQueue, queueCounts } from '../src/api/queues.js';

const admin = { id: 1, email: 'dev@cubehq.ai', name: 'Dev', role: 'admin', canSendAsShared: true } as any;
const t = async (label: string, fn: () => Promise<any>) => {
  const s = Date.now();
  let n = '';
  try { const r = await fn(); n = Array.isArray(r?.items) ? ` (${r.items.length} rows)` : ''; }
  catch (e: any) { n = ' ERROR ' + String(e.message).slice(0, 60); }
  console.log(`${String(Date.now() - s).padStart(6)} ms  ${label}${n}`);
};

// Round-trip floor: how much of everything below is just network to Neon.
await t('SELECT 1 (network floor)', () => query('SELECT 1'));
await t('SELECT 1 again', () => query('SELECT 1'));

const filters = { view: 'all', waitHours: 12, waitOp: 'gt', tab: 'needs_reply', limit: 100, offset: 0 } as any;
await t('listQueue needs_reply limit100', () => listQueue(admin, 'needs_reply', filters));
await t('listQueue page 3 (offset 200)', () => listQueue(admin, 'needs_reply', { ...filters, offset: 200 }));
await t('queueCounts', () => queueCounts(admin, 'all'));
await t('inboxFacets', () => inboxFacets(admin, filters));
console.log('--- the three above are what one inbox page load costs ---');
await closePool();
