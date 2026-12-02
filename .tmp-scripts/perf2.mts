import { closePool, query } from '../src/db/pool.js';
import { getThread } from '../src/api/compose.js';
const admin = { id: 1, email: 'dev@cubehq.ai', name: 'Dev', role: 'admin', canSendAsShared: true } as any;
const t = async (label: string, fn: () => Promise<any>) => {
  const s = Date.now();
  let note = '';
  try {
    const r = await fn();
    if (r?.messages) note = ` (${r.messages.length} msgs, ${(JSON.stringify(r).length / 1024).toFixed(0)} KB)`;
  } catch (e: any) { note = ' ERROR ' + String(e.message).slice(0, 70); }
  console.log(`${String(Date.now() - s).padStart(6)} ms  ${label}${note}`);
};
await query('SELECT 1');
const picks = await query<any>(`
  SELECT i.id, count(m.id)::int AS msgs FROM items i
    JOIN messages m ON m.conversation_id = i.conversation_id
   WHERE i.state='needs_reply' AND i.source='gmail'
   GROUP BY i.id ORDER BY msgs DESC LIMIT 1`);
const typical = await query<any>(`
  SELECT i.id FROM items i WHERE i.state='needs_reply' AND i.source='gmail' LIMIT 1`);
console.log('heaviest open item:', JSON.stringify(picks[0]));
await t('getThread heaviest (no refresh)', () => getThread(admin, Number(picks[0].id), { refresh: false }));
await t('getThread typical  (no refresh)', () => getThread(admin, Number(typical[0].id), { refresh: false }));
await t('getThread typical  (again)', () => getThread(admin, Number(typical[0].id), { refresh: false }));
await closePool();
