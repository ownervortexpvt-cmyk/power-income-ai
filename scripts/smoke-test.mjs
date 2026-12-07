/* Runtime smoke test for the merged worker with mock env —
   run: node scripts/smoke-test.mjs  (works with placeholder secrets,
   because login happens via admin-key reset-pin like a fresh deploy) */
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const HERE = dirname(fileURLToPath(import.meta.url));
const workerSrc = readFileSync(join(HERE, '..', 'worker.js'), 'utf8');
writeFileSync('/tmp/worker-under-test.mjs', workerSrc);
const W = (await import('/tmp/worker-under-test.mjs')).default;

// ---- mock env ----
const store = new Map();
let writes = 0;
const env = {
  KV: {
    get: (k, t) => Promise.resolve(store.get(k) ?? null),
    put: (k, v) => { writes++; store.set(k, v); return Promise.resolve(); },
    delete: (k) => { store.delete(k); return Promise.resolve(); },
  },
  AIC: { get: () => Promise.resolve(null), put: () => Promise.resolve(), list: () => Promise.resolve({ keys: [] }) },
  AI: { run: async () => ({ response: 'দক্ষ AI ডেলিভারেবল — মক টেস্ট আউটপুট। পরিকল্পনা ও আউটপুট বিস্তারিত।' }) },
  ADMIN_KEY: 'YOUR_ADMIN_KEY',
};
const ctx = { waitUntil: (p) => p };

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + JSON.stringify(extra).slice(0, 220) : '')); }
}
const J = (r) => r.json();

// 1. GET /
let r = await W.fetch(new Request('https://x.workers.dev/'), env, ctx);
let html = await r.text();
ok('GET / 200', r.status === 200);
const verMatch = workerSrc.match(/const VER = '([^']+)'/);
ok('dashboard serves VER ' + (verMatch ? verMatch[1] : '?'), verMatch && html.includes('Power Income AI v' + verMatch[1]), null);
ok('withdraw card in UI', html.includes('wd-go') && html.includes('ব্যাংকে তুলুন'), null);
ok('scroll clip fix live', html.includes('html{overflow-x:clip}'));
ok('old trap gone', !html.includes('html,body{overflow-x:hidden}'));

// 2. GET /store
r = await W.fetch(new Request('https://x.workers.dev/store'), env, ctx);
ok('GET /store 200', r.status === 200);

// 3. first run: set your own PIN via the ADMIN_KEY binding (like a fresh deploy)
r = await W.fetch(new Request('https://x.workers.dev/api/auth/reset-pin', { method: 'POST', body: JSON.stringify({ adminKey: 'YOUR_ADMIN_KEY', newPin: '123456' }) }), env, ctx);
ok('reset-pin via admin key ok', r.status === 200, await J(r));
console.log('  (version check below follows the VER constant in worker.js)');

// 3b. login with the PIN you just set
r = await W.fetch(new Request('https://x.workers.dev/api/auth/login', { method: 'POST', body: JSON.stringify({ phone: '9101951141', pin: '123456' }) }), env, ctx);
const lg = await J(r);
ok('login ok', r.status === 200 && lg.token, lg);
const H = { Authorization: 'Bearer ' + lg.token, 'Content-Type': 'application/json' };
const post = (p, b) => W.fetch(new Request('https://x.workers.dev/api/' + p, { method: 'POST', headers: H, body: JSON.stringify(b || {}) }), env, ctx).then(J);
const get = (p) => W.fetch(new Request('https://x.workers.dev/api/' + p, { headers: H }), env, ctx).then(J);

// 4. state: honest balances with proposals
const st0 = await get('state');
ok('state ok', st0.ok === true);
ok('balances has proposals field', st0.balances && typeof st0.balances.proposals === 'object', st0.balances);

// 5. honest balances: manual invoice counts as pending; auto (proposal) does not
await post('invoice/create', { title: 'manual real order', amount: 250, buyer: 'test client' });
const st1 = await get('state');
const man = (st1.invoices || []).find(x => x.kind === 'manual' && x.status === 'sent');
ok('manual invoice created via API', !!man, st1.invoices && st1.invoices.length);

// 6. engine tick
const tk = await post('engine/tick', {});
ok('engine tick runs', !tk.error && tk.out && typeof tk.out.discovered === 'number', tk);

// 7. invoice mark-paid → real balance (fresh state fetch to see manual invoice)
const stA = await get('state');
const man2 = (stA.invoices || []).find(x => x.kind === 'manual' && x.status === 'sent');
const mp = man2 ? await post('invoice/mark-paid', { id: man2.id, ref: 'UTR123' }) : { error: 'no manual invoice' };
ok('manual invoice paid', !mp.error && mp.invoice && mp.invoice.status === 'paid', mp);
const st2 = await get('state');
ok('total balance = 250 after verified payment', st2.balances.total === 250, st2.balances);
ok('pending drops to 0 after payment', st2.balances.pending === 0, st2.balances);

// 7b. withdraw → bank: success, then over-limit rejected
const wd1 = await post('withdraw', { amount: 100, note: 'bank test' });
ok('withdraw 100 ok', !wd1.error && wd1.withdrawal && wd1.withdrawal.status === 'recorded', wd1);
ok('total = 150 after withdraw', wd1.balances && wd1.balances.total === 150, wd1.balances);
ok('withdrawn tracked = 100', wd1.balances && wd1.balances.withdrawn === 100, wd1.balances);
const wd2 = await post('withdraw', { amount: 500 });
ok('over-limit withdraw rejected', !!wd2.error, wd2);
const st3 = await get('state');
ok('withdrawals listed in state', (st3.withdrawals || []).length === 1, st3.withdrawals);
ok('today earning NOT reduced by withdraw', st3.balances.today === 250, st3.balances);

// 8. KV budget respected
const kvb = st2.kvBudget;
ok('KV writes modest (' + writes + ')', writes < 30, writes);

console.log(fail === 0 ? 'SMOKE PASS (' + pass + ' checks)' : 'SMOKE FAIL: ' + fail + ' failed, ' + pass + ' passed');
process.exit(fail === 0 ? 0 : 1);
