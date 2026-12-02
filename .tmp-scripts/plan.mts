import { closePool, query } from '../src/db/pool.js';
const q = `
  SELECT i.id FROM items i
   WHERE i.state='needs_reply' AND i.source='gmail'
     AND i.last_external_at < now() - interval '12 hours'
   ORDER BY i.last_external_at ASC LIMIT 100`;
const plan = await query<any>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${q}`);
console.log(plan.map((r: any) => r['QUERY PLAN']).join('\n'));
const idx = await query<any>(`SELECT indexname FROM pg_indexes WHERE tablename='items'`);
console.log('\nitems indexes:', idx.map((r:any)=>r.indexname).join(', '));
await closePool();
