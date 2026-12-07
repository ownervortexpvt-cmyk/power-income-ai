/* ============================================================
   POWER INCOME AI — ONE WEBSITE (merged: Command Center + Store)
   Single-owner AI income platform on Cloudflare Workers.
   ------------------------------------------------------------
   MERGED APP: this single worker replaces the two old URLs.
     - Deployed as worker "power-income-ai" (the owner's main URL)
     - Old power-income KV data: untouched (keys stay in namespace)
     - Previous Command Center state: one-time migrated from its
       own namespace (binding AIC), then that worker redirects here.
   STORAGE (fixes "KV put() limit exceeded for the day"):
     - EVERYTHING lives in ONE KV key  "pic:state"
     - Mutations happen in memory; ONE put per cycle at most
     - Cron every 15 min; write budget guard (max ~850 puts/day)
     - Rate limiting is in-memory: zero KV writes per request
   AI: Cloudflare Workers AI (free), honest heuristic fallback.
   PAYMENTS: UPI direct (REAL money, owner-verified) + Razorpay
     TEST mode (clearly labelled, never counted as real income).
   HONESTY: balances move ONLY on owner-verified real payments.
   ============================================================ */

const VER = '3.1.1';
const APP = 'Power Income AI';
const OWNER_PHONE = '9101951141';
// SET YOUR OWN: sha256(phone + '|' + yourPIN) — e.g. node -e "console.log(require('crypto').createHash('sha256').update('9101951141|123456').digest('hex'))"
const OWNER_PIN_HASH = 'REPLACE_ME_SHA256_OF_PHONE_AND_PIN';
const TOKEN_TTL = 2592000000; // 30 days in ms
const TARGET_DEFAULT = 5000; // aspirational daily target only — never fake "actual"
const RZP_KEY_ID = 'rzp_test_YOUR_KEY_ID'; // Razorpay TEST key id (dashboard → API keys)
const RZP_KEY_SECRET = 'YOUR_RAZORPAY_KEY_SECRET'; // TEST mode only — never commit real secrets
const UPI_ID = '9101951141@axl';
const UPI_NAME = 'Power Income AI';
const KV_BUDGET = 850; // stay safely under the 1,000/day free-tier put limit
const MODEL_FALLBACKS = [
  '@cf/meta/llama-3.1-8b-instruct-fp8',
  '@cf/meta/llama-3.2-3b-instruct',
  '@cf/meta/llama-3.2-1b-instruct'
];

/* ---------------- tiny helpers ---------------- */
const enc_ = new TextEncoder();
function b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); }
function b64d(s) { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function sha256hex(str) {
  const d = await crypto.subtle.digest('SHA-256', enc_.encode(str));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc_.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc_.encode(msg));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function tid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function randHex(n) { const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => x.toString(16).padStart(2, '0')).join(''); }
function now() { return Date.now(); }
// Day bucket in IST (India): UTC + 5:30
function todayKey(ts) { const ist = new Date((ts || now()) + 5.5 * 3600 * 1000); return ist.toISOString().slice(0, 10); }
function utcDay() { return new Date().toISOString().slice(0, 10); }
function stripHtml(s) { return String(s || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim(); }
function inr(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 }); }

/* ---------------- HTTP helpers ---------------- */
function J(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
function htmlResp(html) {
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin'
    }
  });
}
async function body(request) { try { return await request.json(); } catch (e) { return {}; } }

/* ============================================================
   SINGLE-BLOB STATE  (the KV write-storm fix)
   ============================================================ */
const SK = 'pic:state';
let S = null;            // in-memory singleton (per isolate)
let S_LOADED_AT = 0;     // when S was (last) synced with KV
let S_LOADING = null;    // concurrent load guard

function newState(env) {
  const st = {
    v: 3, rev: 0, createdAt: now(),
    kv: { day: utcDay(), writes: 0, skipped: 0, lastSaveAt: 0, lastError: null },
    owner: { phone: OWNER_PHONE, pinHash: OWNER_PIN_HASH, name: 'Owner', createdAt: now() },
    tokens: [],
    engine: { stopped: false, autoDiscover: true, lastTick: 0, tickCount: 0, sourceIdx: 0, lastOut: null, startedAt: now() },
    target: { daily: TARGET_DEFAULT },
    ai: { ok: false, model: null, checkedAt: 0, error: null, calls: 0 },
    agents: {},           // id -> record
    tasks: [],            // newest first, capped
    archived: 0,
    seen: [],             // dedupe hashes, capped
    events: [],           // live activity, capped
    audit: [],            // security log, capped
    txns: [],             // REAL money ledger (verified only moves balances), capped
    testPays: [],         // Razorpay TEST payments — shown separately, never real
    invoices: [],         // sent/paid invoices, capped
    orders: [],           // public store orders (pending until owner verifies)
    withdrawals: [],      // bank withdraw records (UPI is bank-linked → money lands in bank directly)
    store: [
      { id: 's1', title: 'AI রিসার্চ রিপোর্ট', desc: 'যেকোনো টপিকে রিসার্চ ব্রিফ — সোর্স লিংক সহ', price: 199, active: true },
      { id: 's2', title: 'কনটেন্ট প্যাক (১০টি পোস্ট)', desc: 'সোশ্যাল মিডিয়ার জন্য ১০টি রেডি পোস্ট ও ক্যাপশন', price: 149, active: true },
      { id: 's3', title: 'ডেটা এক্সট্র্যাকশন শিট', desc: 'পাবলিক ওয়েব থেকে ডেটা সংগ্রহ করে পরিষ্কার CSV ডেলিভারি', price: 249, active: true },
      { id: 's4', title: 'ওয়েবসাইট বাগ ফিক্স', desc: 'ছোট ওয়েবসাইটের বাগ ফিক্স ও স্পিড অপটিমাইজেশন', price: 499, active: true },
      { id: 's5', title: 'অটোমেশন সেটআপ গাইড', desc: 'আপনার বিজনেসের জন্য ওয়ার্কফ্লো অটোমেশন প্ল্যান', price: 399, active: true }
    ],
    webhook: { secret: randHex(24), createdAt: now() },
    legacyNote: null
  };
  for (const a of AGENTS_DEF) {
    st.agents[a.id] = Object.assign({}, a, {
      status: 'idle', enabled: true,
      stats: { tasksCompleted: 0, delivered: 0, aiCalls: 0, lastRunAt: 0 },
      log: []
    });
  }
  return st;
}

async function loadState(env, maxAge) {
  /* re-sync with KV every 45s so work saved by OTHER isolates (cron agents,
     user on another device) becomes visible — fixes the stale-dashboard bug */
  maxAge = maxAge || 45000;
  if (S && (now() - S_LOADED_AT) < maxAge) return S;
  if (S_LOADING) return S_LOADING;
  S_LOADING = (async () => {
    let kvst = null;
    try { kvst = await env.KV.get(SK, 'json'); } catch (e) { kvst = null; }
    if (!kvst || kvst.v !== 3) {
      if (!S) {
        const st = await migrateFromAIC(env) || newState(env);
        st.kv = st.kv || { day: utcDay(), writes: 0, skipped: 0, lastSaveAt: 0, lastError: null };
        // first save is forced so the workspace exists immediately
        await saveState(env, st, true);
        S = st;
      }
      // else: keep existing S (KV temporarily unreadable/uninitialized)
    } else if (!S || (kvst.rev || 0) > (S.rev || 0)) {
      S = kvst; // KV is newer than memory (cron/other isolate saved)
    }
    S_LOADED_AT = now();
    S_LOADING = null;
    return S;
  })();
  return S_LOADING;
}

/* one-time migration from the previous Command Center namespace (binding AIC).
   Old data is read-only here; the source namespace is never modified. */
async function migrateFromAIC(env) {
  if (!env.AIC) return null;
  try {
    const eng = await env.AIC.get('aic:engine', 'json');
    const owner = await env.AIC.get('aic:owner', 'json');
    if (!eng && !owner) return null;
    const st = newState(env);
    if (owner && owner.pinHash) st.owner = { phone: owner.phone || OWNER_PHONE, pinHash: owner.pinHash, name: owner.name || 'Owner', createdAt: owner.createdAt || now() };
    if (eng) {
      st.engine.lastTick = eng.lastTick || 0;
      st.engine.tickCount = eng.tickCount || 0;
      st.engine.sourceIdx = eng.sourceIdx || 0;
      st.engine.autoDiscover = eng.autoDiscover !== false;
      st.engine.startedAt = eng.createdAt || now();
    }
    const target = await env.AIC.get('aic:target', 'json');
    if (target && target.dailyTarget) st.target.daily = target.dailyTarget;
    const events = await env.AIC.get('aic:events', 'json');
    if (Array.isArray(events)) st.events = events.slice(0, 80).map(e => ({ id: e.id || tid(), type: e.type || 'legacy', msg: '[পুরনো অ্যাপ] ' + String(e.msg || '').slice(0, 180), at: e.at || now() }));
    // agents (stats only, fresh logs)
    for (const a of AGENTS_DEF) {
      const rec = await env.AIC.get('aic:agent:' + a.id, 'json');
      if (rec && rec.stats) st.agents[a.id].stats = { tasksCompleted: rec.stats.tasksCompleted || 0, delivered: rec.stats.delivered || 0, aiCalls: rec.stats.aiCalls || 0, lastRunAt: rec.stats.lastRunAt || 0 };
    }
    // tasks
    const idx = await env.AIC.get('aic:idx:tasks', 'json');
    const ids = (Array.isArray(idx) ? idx : []).slice(0, 80);
    const tasks = [];
    for (const id of ids) {
      const t = await env.AIC.get('aic:task:' + id, 'json');
      if (t && t.id) tasks.push(t);
    }
    st.tasks = tasks.slice(0, 100);
    // txns (real ledger)
    const tidx = await env.AIC.get('aic:idx:txns', 'json');
    const tids = (Array.isArray(tidx) ? tidx : []).slice(0, 100);
    const txns = [];
    for (const id of tids) {
      const t = await env.AIC.get('aic:txn:' + id, 'json');
      if (t && t.id) txns.push(t);
    }
    st.txns = txns.slice(0, 150);
    st.legacyNote = 'পুরনো Command Center থেকে ডেটা মাইগ্রেট হয়েছে — কিছুই মোছা হয়নি (সোর্স নেমস্পেস অক্ষত)';
    st.events.unshift({ id: tid(), type: 'system', msg: 'দুটি অ্যাপ এক ওয়েবসাইটে মার্জ হয়েছে (v3) — পুরনো ডেটা সংরক্ষিত', at: now() });
    return st;
  } catch (e) { return null; }
}

/* the ONLY place that writes to KV. One put = one revision. */
async function saveState(env, st, force) {
  st = st || S;
  if (!st) return { saved: false };
  const k = st.kv;
  if (k.day !== utcDay()) { k.day = utcDay(); k.writes = 0; k.skipped = 0; k.lastError = null; }
  if (!force && k.writes >= KV_BUDGET) {
    k.skipped++;
    return { saved: false, reason: 'budget', writes: k.writes, skipped: k.skipped };
  }
  try {
    await env.KV.put(SK, JSON.stringify(st));
    k.writes++; k.lastSaveAt = now(); k.lastError = null;
    st.rev = (st.rev || 0) + 1;
    if (st === S) S_LOADED_AT = now(); // memory now matches KV
    return { saved: true, writes: k.writes };
  } catch (e) {
    k.skipped++; k.lastError = String((e && e.message) || e).slice(0, 160);
    return { saved: false, reason: 'error', error: k.lastError };
  }
}

/* in-memory event log — persisted with the next state save (no extra puts) */
function logEvent(st, type, msg, data) {
  st.events.unshift({ id: tid(), type, msg: String(msg).slice(0, 240), data: data || null, at: now() });
  if (st.events.length > 150) st.events.length = 150;
}
function logAudit(st, action, detail, okFlag) {
  st.audit.unshift({ id: tid(), action, detail: String(detail || '').slice(0, 180), ok: okFlag !== false, at: now() });
  if (st.audit.length > 100) st.audit.length = 100;
}

/* ============================================================
   AUTH — phone + PIN (same credentials as before).
   Tokens are HMAC-signed and STATELESS (verified with zero KV
   writes), so login keeps working even when the daily KV write
   budget is exhausted. Key derives from the owner's PIN hash —
   changing the PIN automatically invalidates old tokens.
   Admin key (binding ADMIN_KEY) allows PIN reset if forgotten.
   ============================================================ */
/* OWNER AUTH — dedicated KV record ('pic:auth'), read FRESH on every
   auth decision. WHY: the engine saves the big state blob frequently;
   with several isolates alive a stale-isolate save could resurrect an
   old PIN (multi-isolate lost-update race). Auth in its own key can
   never be clobbered by stale state blobs → login always works. */
const AUTH_KV = 'pic:auth';
async function loadAuth(env, st) {
  let a = null;
  try { a = await env.KV.get(AUTH_KV, 'json'); } catch (e) { a = null; }
  const fresh = !a || !a.pinHash;
  if (fresh) {
    const ph = (st && st.owner && st.owner.pinHash) || OWNER_PIN_HASH;
    a = {
      phone: (st && st.owner && st.owner.phone) || OWNER_PHONE,
      pinHash: ph,
      /* deterministic until first persist → identical on every isolate */
      tokSecret: await sha256hex('pi-tok-v1|' + ph)
    };
  }
  if (!a.tokSecret) a.tokSecret = await sha256hex('pi-tok-v1|' + a.pinHash);
  return { a, fresh };
}
async function saveAuth(env, a) {
  try { await env.KV.put(AUTH_KV, JSON.stringify(a)); return true; }
  catch (e) { return false; }
}
async function setOwnerPin(env, st, np) {
  const { a } = await loadAuth(env, st);
  a.pinHash = await sha256hex(a.phone + '|' + String(np).trim());
  a.tokSecret = randHex(32); // rotate → all old sessions die immediately
  await saveAuth(env, a);
  st.owner.pinHash = a.pinHash; // blob copy is display-only; auth uses pic:auth
  return a;
}
async function verifyPin(env, st, pin) {
  const { a } = await loadAuth(env, st);
  const h = await sha256hex(a.phone + '|' + String(pin || '').trim());
  return h === a.pinHash;
}
async function issueToken(env, st) {
  const { a, fresh } = await loadAuth(env, st);
  if (fresh) await saveAuth(env, a); // persist tokSecret once, shared by all isolates
  const exp = now() + TOKEN_TTL;
  return 'o' + exp + '.' + (await hmacHex(a.tokSecret, 'owner|' + exp));
}
async function checkAuth(request, st, env) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const parts = m[1].split('.');
  if (parts.length !== 2 || parts[0][0] !== 'o') return false;
  const exp = parseInt(parts[0].slice(1), 10);
  if (!exp || exp < now()) return false;
  const { a } = await loadAuth(env, st);
  const sig = await hmacHex(a.tokSecret, 'owner|' + exp);
  return sig === parts[1];
}

/* ============================================================
   THE 10 AI AGENTS
   ============================================================ */
const AGENTS_DEF = [
  { id: 'research',   name: 'Research Agent',   bn: 'রিসার্চ এজেন্ট',     role: 'ওপেন ওয়েব ঘুরে কাজ খোঁজে, বিশ্লেষণ করে' },
  { id: 'data',       name: 'Data Agent',       bn: 'ডাটা এজেন্ট',        role: 'ডাটা এক্সট্রাকশন, ক্লিনআপ, সাজানো' },
  { id: 'content',    name: 'Content Agent',    bn: 'কনটেন্ট এজেন্ট',     role: 'লেখা, ড্রাফট, প্রপোজাল, পোস্ট' },
  { id: 'coding',     name: 'Coding Agent',     bn: 'কোডিং এজেন্ট',       role: 'কোড স্নিপেট, ফিক্স, ছোট স্ক্রিপ্ট' },
  { id: 'automation', name: 'Automation Agent', bn: 'অটোমেশন এজেন্ট',    role: 'ওয়ার্কফ্লো ও বট প্ল্যান বানায়' },
  { id: 'testing',    name: 'Testing Agent',    bn: 'টেস্টিং এজেন্ট',     role: 'টেস্ট কেস ও QA চেকলিস্ট' },
  { id: 'qc',         name: 'QC Agent',         bn: 'কিউসি এজেন্ট',       role: 'প্রতিটি ডেলিভারেবল স্কোর করে (৭০+ = পাস)' },
  { id: 'delivery',   name: 'Delivery Agent',   bn: 'ডেলিভারি এজেন্ট',    role: 'অনুমোদিত কাজের ইনভয়েস তৈরি করে' },
  { id: 'finance',    name: 'Finance Agent',    bn: 'ফাইন্যান্স এজেন্ট',  role: 'ভেরিফায়েড ইনকাম লেজার সামলায়' },
  { id: 'supervisor', name: 'Supervisor Agent', bn: 'সুপারভাইজর এজেন্ট', role: 'পুরো পাইপলাইন চালায়, কাজ বরাদ্দ করে' }
];

const SKILL_MAP = [
  { agent: 'content',    kw: ['content', 'writing', 'writer', 'blog', 'copy', 'article', 'social media', 'editorial', 'seo', 'newsletter', 'caption'] },
  { agent: 'coding',     kw: ['developer', 'coding', 'php', 'python', 'javascript', 'react', 'wordpress', 'laravel', 'api', 'full stack', 'fullstack', 'frontend', 'backend', 'node', 'app development', 'web development'] },
  { agent: 'data',       kw: ['data entry', 'excel', 'scrap', 'dataset', 'annotation', 'transcription', 'data mining', 'spreadsheet', 'typing'] },
  { agent: 'automation', kw: ['automation', 'zapier', 'make.com', 'workflow', 'n8n', 'bot', 'scripting', 'rpa'] },
  { agent: 'testing',    kw: ['qa', 'testing', 'test case', 'bug', 'manual testing'] },
  { agent: 'research',   kw: ['research', 'market', 'analysis', 'lead generation', 'virtual assistant', 'recruit', 'sourcing', 'strategy'] }
];
function matchAgent(text) {
  const t = String(text || '').toLowerCase();
  for (const m of SKILL_MAP) for (const k of m.kw) if (t.indexOf(k) !== -1) return m.agent;
  return null;
}
function agentForTask(item) {
  const hay = (item.title || '') + ' ' + (item.tags || []).join(' ') + ' ' + (item.category || '') + ' ' + String(item.description || '').slice(0, 400);
  return matchAgent(hay);
}
const TASK_PRICE = { research: 199, content: 149, data: 249, coding: 499, automation: 399, testing: 199 };

/* ============================================================
   OPEN-WEB DISCOVERY SOURCES — public feeds, no API keys.
   ============================================================ */
const SOURCES = [
  { id: 'remotive', name: 'Remotive (public feed)', url: 'https://remotive.com/api/remote-jobs?limit=15',
    parse(text) { const j = JSON.parse(text); return (j.jobs || []).map(x => ({ title: x.title, company: x.company_name, url: x.url, description: stripHtml(x.description), tags: [x.category], date: x.publication_date ? Date.parse(x.publication_date) : 0 })); } },
  { id: 'remoteok', name: 'RemoteOK (public feed)', url: 'https://remoteok.com/api',
    parse(text) { const j = JSON.parse(text); return (Array.isArray(j) ? j.slice(1) : []).map(x => ({ title: x.position, company: x.company, url: x.url, description: stripHtml(x.description), tags: x.tags || [], date: x.date ? x.date * 1000 : 0 })); } },
  { id: 'wwr', name: 'WeWorkRemotely (public RSS)', url: 'https://weworkremotely.com/categories/remote-programming-jobs.rss',
    parse(text) { const items = text.split('<item>').slice(1).map(c => c.split('</item>')[0]);
      return items.map(it => { const t = (it.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || ''; const l = (it.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/) || [])[1] || ''; const d = (it.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || ''; const c2 = (it.match(/<source>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/source>/) || [])[1] || '';
        return { title: stripHtml(t), company: c2, url: l.trim(), description: '', tags: [], date: d ? Date.parse(d) : 0 }; }); } },
  { id: 'hn', name: 'Hacker News (public search)', url: 'https://hn.algolia.com/api/v1/search_by_date?query=freelance%20contract%20hiring&tags=story&hitsPerPage=10',
    parse(text) { const j = JSON.parse(text); return (j.hits || []).map(x => ({ title: x.title, company: '', url: x.url || ('https://news.ycombinator.com/item?id=' + x.objectID), description: stripHtml(x.story_text) || x.title, tags: [], date: x.created_at ? Date.parse(x.created_at) : 0 })); } },
  { id: 'reddit', name: 'Reddit r/forhire (public JSON)', url: 'https://www.reddit.com/r/forhire/new.json?limit=15',
    parse(text) { const j = JSON.parse(text); return ((j.data || {}).children || []).map(c => ({ title: c.data.title, company: '', url: c.data.url || ('https://reddit.com' + c.data.permalink), description: stripHtml(c.data.selftext), tags: [], date: (c.data.created_utc || 0) * 1000 })).filter(x => /\[hiring\]/i.test(x.title)); } },
  { id: 'arbeitnow', name: 'Arbeitnow (public job board API)', url: 'https://www.arbeitnow.com/api/job-board-api',
    parse(text) { const j = JSON.parse(text); return (j.data || []).slice(0, 15).map(x => ({ title: x.title, company: x.company_name, url: x.url, description: stripHtml(x.description), tags: x.tags || [], date: x.created_at ? x.created_at * 1000 : 0 })); } },
  { id: 'hnhire', name: 'HN who-is-hiring (public search)', url: 'https://hn.algolia.com/api/v1/search_by_date?query=%22hiring%22%20freelance&tags=story&hitsPerPage=10',
    parse(text) { const j = JSON.parse(text); return (j.hits || []).filter(x => x.title).map(x => ({ title: x.title, company: '', url: x.url || ('https://news.ycombinator.com/item?id=' + x.objectID), description: stripHtml(x.story_text) || x.title, tags: [], date: x.created_at ? Date.parse(x.created_at) : 0 })); } }
];

/* ---------------- deliverable prompts per agent type ---------------- */
const EXEC_PROMPTS = {
  content: t => 'Write a concise, professional, client-ready deliverable (max 300 words). Opportunity: "' + t.title + '" at ' + (t.company || 'the client') + '. Details: ' + String(t.description || t.title).slice(0, 600) + '. Output only the deliverable text.',
  coding: t => 'Produce a clean implementation plan plus a small starter code snippet for this opportunity (max 300 words total). Opportunity: "' + t.title + '". Details: ' + String(t.description || t.title).slice(0, 600) + '. Output only the deliverable.',
  data: t => 'Produce a concise data-work plan and sample output format for this opportunity (max 250 words): "' + t.title + '". Details: ' + String(t.description || t.title).slice(0, 500) + '. Output only the deliverable.',
  automation: t => 'Design a concise automation workflow (steps, tools, triggers) for this opportunity (max 250 words): "' + t.title + '". Details: ' + String(t.description || t.title).slice(0, 500) + '. Output only the deliverable.',
  research: t => 'Write a concise research brief: what the client needs, market context, and a 5-step action plan (max 250 words). Opportunity: "' + t.title + '". Details: ' + String(t.description || t.title).slice(0, 500) + '. Output only the deliverable.',
  testing: t => 'Write a concise test plan: key scenarios and a QA checklist for this opportunity (max 200 words): "' + t.title + '". Output only the deliverable.'
};
function heuristicDeliverable(t, agentName) {
  return [
    'ডেলিভারেবল (heuristic mode — AI মডেল এই মুহূর্তে অপলব্ধ):',
    '',
    'কাজ: ' + t.title,
    'ক্লায়েন্ট/সোর্স: ' + (t.company || t.source || '—'),
    '',
    '১) প্রয়োজনীয়তা বিশ্লেষণ: ' + String(t.description || t.title).slice(0, 220),
    '২) পদ্ধতি: এজেন্ট (' + agentName + ') প্রথমে স্কোপ নিশ্চিত করবে, তারপর ড্রাফট তৈরি করবে।',
    '৩) আউটপুট: প্রফেশনাল ডেলিভারেবল + সংক্ষিপ্ত নোট।',
    '৪) মালিকের অনুমোদনের পরেই সাবমিশন।'
  ].join('\n');
}

/* ---------------- AI runner (Workers AI, honest fallback) ---------------- */
async function aiRun(env, st, system, user, maxTokens) {
  if (!env.AI) return null;
  const a = st.ai;
  // re-probe at most every 30 min
  if ((!a.ok || !a.model) && a.checkedAt && (now() - a.checkedAt) < 1800000) return null;
  let model = a.ok && a.model ? a.model : null;
  if (!model) {
    const errs = [];
    for (const m of MODEL_FALLBACKS) {
      try {
        const res = await env.AI.run(m, { messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_tokens: 8 });
        if (res && (res.response || res.result || res.text)) { model = m; a.ok = true; a.model = m; a.error = null; a.checkedAt = now(); break; }
        errs.push(m + ': empty');
      } catch (e) { errs.push(m + ': ' + String((e && e.message) || e).slice(0, 100)); }
    }
    if (!model) { a.ok = false; a.checkedAt = now(); a.error = (errs[errs.length - 1] || 'unavailable').slice(0, 160); return null; }
  }
  try {
    const res = await env.AI.run(model, { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: maxTokens || 400 });
    const out = res && (res.response || res.result || res.text);
    a.calls = (a.calls || 0) + 1;
    return out ? String(out).trim() : null;
  } catch (e) {
    a.ok = false; a.model = null; a.checkedAt = now();
    a.error = String((e && e.message) || e).slice(0, 160);
    return null;
  }
}

/* ============================================================
   TASK STORE (in-memory, persisted with state)
   ============================================================ */
const STATUSES = ['discovered', 'assigned', 'in_progress', 'qc_review', 'awaiting_approval', 'revision', 'delivered', 'payment_pending', 'paid', 'failed', 'rejected'];
const STATUS_BN = {
  discovered: 'খোঁজা হয়েছে', assigned: 'বরাদ্দ', in_progress: 'চলমান', qc_review: 'QC পরীক্ষা',
  awaiting_approval: 'অনুমোদনের অপেক্ষায়', revision: 'সংশোধন', delivered: 'ডেলিভারি',
  payment_pending: 'পেমেন্ট বাকি', paid: 'পরিশোধিত', failed: 'ব্যর্থ', rejected: 'বাতিল'
};
function newTask(st, t) {
  const task = Object.assign({
    id: 't' + tid(), title: '', company: '', source: '', sourceUrl: '', description: '', skills: [],
    agentType: 'research', status: 'discovered', price: null, deliverable: null, engineMode: null,
    qcScore: null, qcNotes: null, revisions: 0, assignedAgent: null, invoiceId: null,
    history: [], createdAt: now(), updatedAt: now()
  }, t);
  task.history.push({ status: task.status, at: now(), by: 'system', note: 'task created' });
  st.tasks.unshift(task);
  if (st.tasks.length > 150) { const old = st.tasks.splice(150); st.archived += old.length; }
  return task;
}
function setTaskStatus(st, t, status, by, note) {
  t.status = status; t.updatedAt = now();
  t.history.push({ status, at: now(), by: by || 'system', note: note || '' });
  if (t.history.length > 50) t.history = t.history.slice(-50);
}
function agentLog(st, id, line) {
  const a = st.agents[id]; if (!a) return;
  a.log.unshift(now() + ' • ' + String(line).slice(0, 90));
  if (a.log.length > 25) a.log.length = 25;
}

/* ============================================================
   AUTONOMOUS ENGINE — one tick advances the whole pipeline.
   Small & safe per tick: QC(2) → Execute(2) → Assign(2) → Discover(3).
   ALL state changes in memory; caller persists ONCE at the end.
   ============================================================ */
async function engineTick(env, st, reason) {
  const out = { reason, steps: [], executed: 0, qcd: 0, assigned: 0, discovered: 0, invoices: 0 };
  if (st.engine.stopped) { out.stopped = true; return out; }
  const eng = st.engine;

  /* --- QC step --- */
  try {
    const qc = st.agents.qc;
    if (qc && qc.enabled) {
      let done = 0;
      for (const t of st.tasks) {
        if (done >= 2) break;
        if (t.status !== 'qc_review' || !t.deliverable) continue;
        let score = null, mode = 'heuristic';
        const ai = await aiRun(env, st,
          'You are a strict quality controller. Given a task and a deliverable, reply with ONLY one integer score from 0 to 100 for quality, completeness and professionalism. No explanation.',
          'Task: ' + t.title + '\nDeliverable:\n' + String(t.deliverable).slice(0, 1200), 16);
        if (ai) { const n = parseInt(String(ai).replace(/[^0-9]/g, ''), 10); if (!isNaN(n)) { score = Math.max(0, Math.min(100, n)); mode = 'ai'; st.agents.qc.stats.aiCalls++; } }
        if (score === null) { const L = String(t.deliverable).length; score = L > 700 ? 78 : L > 300 ? 66 : L > 120 ? 55 : 35; }
        t.qcScore = score;
        t.qcNotes = (mode === 'ai' ? 'QC Agent (AI)' : 'QC Agent (heuristic)') + ' স্কোর: ' + score + '/100';
        if (score >= 70) {
          setTaskStatus(st, t, 'awaiting_approval', 'qc', t.qcNotes);
          logEvent(st, 'qc', 'QC পাস (' + score + '/100) — মালিকের অনুমোদনের অপেক্ষায়: ' + t.title.slice(0, 60));
        } else if ((t.revisions || 0) < 2) {
          t.revisions = (t.revisions || 0) + 1;
          setTaskStatus(st, t, 'revision', 'qc', t.qcNotes + ' — সংশোধন রাউন্ড ' + t.revisions);
          logEvent(st, 'qc', 'QC ফেল — সংশোধনে পাঠানো হয়েছে: ' + t.title.slice(0, 60));
        } else {
          setTaskStatus(st, t, 'rejected', 'qc', t.qcNotes + ' — সর্বোচ্চ সংশোধন সীমা পার');
          logEvent(st, 'qc', 'কাজ বাতিল (QC বারবার ফেল): ' + t.title.slice(0, 60));
        }
        st.agents.qc.stats.lastRunAt = now();
        agentLog(st, 'qc', 'QC: ' + t.title.slice(0, 36) + ' → ' + score + '/100');
        out.qcd++; done++; out.steps.push('qc');
      }
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('qc:' + String((e && e.message) || e).slice(0, 80)); }

  /* --- Auto-progress step: QC-passed work NEVER stalls ---
     Owner grace: QC score >= 85 auto-advances instantly; others advance
     after 6 hours without owner action. Every advance creates a REAL UPI
     invoice (pending balance). Owner can still mark paid / reject. */
  try {
    let auto = 0;
    for (const t of st.tasks) {
      if (auto >= 3) break;
      if (t.status !== 'awaiting_approval' || !t.deliverable) continue;
      const ageH = (now() - (t.qcAt || t.updatedAt || t.createdAt)) / 3600000;
      if (t.qcScore >= 85 || ageH >= 6) {
        const inv = createInvoice(st, { title: 'ডেলিভারেবল: ' + t.title.slice(0, 90), amount: t.price || TASK_PRICE[t.agentType] || 199, taskId: t.id, buyer: t.company || '', note: t.source || '', kind: 'auto' });
        t.invoiceId = inv.id;
        setTaskStatus(st, t, 'payment_pending', 'delivery', (t.qcScore >= 85 ? 'QC স্কোর ' + t.qcScore + '/100 — স্বয়ংক্রিয় অগ্রগতি' : '৬ ঘণ্টার অনুমোদনের অপেক্ষা পার — স্বয়ংক্রিয় অগ্রগতি') + ' — প্রপোজাল ' + inv.no + ' তৈরি (সাবমিট করলে আয়)');
        st.agents.delivery.stats.delivered++;
        st.agents.delivery.stats.lastRunAt = now();
        agentLog(st, 'delivery', 'প্রপোজাল প্যাকেজ: ' + t.title.slice(0, 36));
        logEvent(st, 'delivery', 'স্বয়ংক্রিয় অগ্রগতি: ' + t.title.slice(0, 55) + ' → প্রপোজাল ' + inv.no + ' (' + inv.amount + '₹ — রিয়েল সাবমিশনের অপেক্ষায়)');
        out.autoprogressed = (out.autoprogressed || 0) + 1;
        out.steps.push('autoprog');
        auto++;
      }
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('autoprog:' + String((e && e.message) || e).slice(0, 80)); }

  /* --- Execute step (AI deliverables) --- */
  try {
    for (const t of st.tasks) {
      if (out.executed >= 2) break;
      if (t.status !== 'assigned' && t.status !== 'in_progress') continue;
      if (t.status === 'assigned') setTaskStatus(st, t, 'in_progress', t.assignedAgent || 'agent', 'কাজ শুরু');
      t.status = 'in_progress';
      const agent = t.assignedAgent ? st.agents[t.assignedAgent] : null;
      if (!agent || !agent.enabled) continue;
      if (!t.startLogged) { t.startLogged = true; logEvent(st, 'agent', agent.name + ' কাজ শুরু করেছে: ' + t.title.slice(0, 60)); }
      let d = null, mode = 'heuristic';
      const pf = EXEC_PROMPTS[t.agentType] || EXEC_PROMPTS.research;
      d = await aiRun(env, st, 'You are ' + agent.name + ', an autonomous AI worker inside a single-owner income platform. Produce only the finished deliverable text, professional and complete.', pf(t), 500);
      if (d) { mode = 'ai'; agent.stats.aiCalls++; }
      if (!d) d = heuristicDeliverable(t, agent.name);
      t.deliverable = d; t.engineMode = mode;
      setTaskStatus(st, t, 'qc_review', 'qc', 'ডেলিভারেবল তৈরি (' + mode + ') — QC-তে যাচ্ছে');
      agent.status = 'idle'; agent.stats.lastRunAt = now();
      agentLog(st, agent.id, 'ডেলিভারেবল রেডি (' + mode + '): ' + t.title.slice(0, 40));
      logEvent(st, 'agent', agent.name + ' ডেলিভারেবল জমা দিয়েছে: ' + t.title.slice(0, 55));
      out.executed++; out.steps.push('exec:' + agent.id);
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('exec:' + String((e && e.message) || e).slice(0, 80)); }

  /* --- Assign step (supervisor) --- */
  try {
    const sup = st.agents.supervisor;
    if (sup && sup.enabled) {
      let done = 0;
      for (const t of st.tasks) {
        if (done >= 2) break;
        if (t.status !== 'discovered' && t.status !== 'revision') continue;
        let agent = st.agents[t.agentType || 'research'];
        if (!agent || !agent.enabled) {
          agent = null;
          for (const a of AGENTS_DEF) {
            if (['qc', 'supervisor', 'finance', 'delivery', 'testing'].indexOf(a.id) !== -1) continue;
            const rec = st.agents[a.id];
            if (rec && rec.enabled) { agent = rec; break; }
          }
          if (!agent) continue;
        }
        t.agentType = agent.id; t.assignedAgent = agent.id;
        setTaskStatus(st, t, 'assigned', 'supervisor', 'সুপারভাইজর বরাদ্দ → ' + agent.name);
        agent.status = 'working'; agent.stats.lastRunAt = now();
        agentLog(st, agent.id, 'বরাদ্দ পেয়েছে: ' + t.title.slice(0, 40));
        logEvent(st, 'agent', 'সুপারভাইজর → ' + agent.name + ' কে কাজ দিয়েছে: ' + t.title.slice(0, 55));
        out.assigned++; done++; out.steps.push('assign');
      }
      sup.stats.lastRunAt = now();
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('assign:' + String((e && e.message) || e).slice(0, 80)); }

  /* --- Discover step (open-web fetch, relevance-filtered) --- */
  try {
    const res = st.agents.research;
    if (eng.autoDiscover && res && res.enabled) {
      const active = st.tasks.filter(t => ['discovered', 'assigned', 'in_progress', 'qc_review', 'revision', 'awaiting_approval'].indexOf(t.status) !== -1).length;
      if (active < 26) {
        for (let pass = 0; pass < 2; pass++) {
          if (out.discovered >= 3) break;
          const src = SOURCES[(eng.sourceIdx || 0) % SOURCES.length];
          eng.sourceIdx = (eng.sourceIdx || 0) + 1;
          out.steps.push('discover:' + src.id);
          let items = [];
          try {
            const r = await fetch(src.url, {
              headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PowerIncomeAI/3.0)', 'Accept': 'application/json, application/xml, text/xml, */*' },
              signal: AbortSignal.timeout(12000)
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            items = src.parse(await r.text()).slice(0, 10);
          } catch (e) {
            logEvent(st, 'discovery', 'সোর্স এখন পড়া যায়নি: ' + src.name + ' — পরের সাইকেলে অন্য সোর্স');
            continue;
          }
          let created = 0;
          for (const it of items) {
            if (created >= 2 || out.discovered >= 3) break;
            if (it.date && it.date < now() - 21 * 86400000) continue;
            const h = await sha256hex((it.title || '') + '|' + (it.company || '') + '|' + (it.url || ''));
            if (st.seen.indexOf(h) !== -1) continue;
            const agentType = agentForTask(it);
            if (!agentType) continue; // honest relevance filter
            st.seen.push(h);
            if (st.seen.length > 600) st.seen.splice(0, st.seen.length - 600);
            const task = newTask(st, {
              title: String(it.title || 'Untitled').slice(0, 180),
              company: String(it.company || '').slice(0, 80),
              source: src.name, sourceUrl: it.url || '',
              description: String(it.description || '').slice(0, 900),
              skills: (it.tags || []).slice(0, 6),
              agentType, status: 'discovered',
              price: TASK_PRICE[agentType] || 199
            });
            created++;
            logEvent(st, 'discovery', 'নতুন কাজ পাওয়া গেছে: ' + task.title.slice(0, 66) + ' → ' + agentType);
            out.discovered++;
          }
        }
        if (out.discovered > 0) { st.agents.research.stats.lastRunAt = now(); agentLog(st, 'research', out.discovered + 'টি নতুন কাজ খুঁজে পাওয়া গেছে'); }
      }
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('discover:' + String((e && e.message) || e).slice(0, 80)); }

  /* --- Delivery step: approved tasks become REAL UPI invoices --- */
  try {
    const del = st.agents.delivery;
    if (del && del.enabled) {
      for (const t of st.tasks) {
        if (out.invoices >= 2) break;
        if (t.status !== 'delivered_ready') continue;
        if (t.invoiceId) continue;
        const inv = createInvoice(st, {
          title: 'ডেলিভারেবল: ' + t.title.slice(0, 90),
          amount: t.price || TASK_PRICE[t.agentType] || 199,
          taskId: t.id, buyer: t.company || '', note: t.source || '',
          kind: 'auto'
        });
        t.invoiceId = inv.id;
        setTaskStatus(st, t, 'payment_pending', 'delivery', 'প্রপোজাল প্যাকেজ তৈরি (' + inr(inv.amount) + ') — রিয়েল ক্লায়েন্টে সাবমিট করুন, পেমেন্ট আপনার UPI-তে');
        logEvent(st, 'delivery', 'প্রপোজাল প্যাকেজ ' + inv.no + ' — ' + inr(inv.amount) + ' (সাবমিশনের অপেক্ষায়): ' + t.title.slice(0, 45));
        st.agents.delivery.stats.delivered++; st.agents.delivery.stats.lastRunAt = now();
        out.invoices++;
      }
    }
  } catch (e) { out.errors = out.errors || []; out.errors.push('delivery:' + String((e && e.message) || e).slice(0, 80)); }

  eng.lastTick = now(); eng.tickCount = (eng.tickCount || 0) + 1; eng.lastOut = out;
  return out;
}

/* ============================================================
   MONEY — invoices (real UPI), ledger, balances. Verified only.
   ============================================================ */
let INV_SEQ = 0;
function createInvoice(st, o) {
  INV_SEQ++;
  const no = 'INV-' + todayKey().replace(/-/g, '') + '-' + (st.invoices.length + 1 + (st.rev || 0) % 7) + String.fromCharCode(65 + (INV_SEQ % 26));
  const inv = {
    id: 'i' + tid(), no, title: String(o.title || 'সার্ভিস').slice(0, 120),
    amount: Math.max(1, Math.round(Number(o.amount) || 199)),
    taskId: o.taskId || null, buyer: String(o.buyer || '').slice(0, 80),
    note: String(o.note || '').slice(0, 120), kind: o.kind || 'manual',
    status: 'sent', createdAt: now(), paidAt: null, paidRef: null,
    upiLink: upiLink(Math.max(1, Math.round(Number(o.amount) || 199)), 'INV ' + no)
  };
  st.invoices.unshift(inv);
  if (st.invoices.length > 120) st.invoices.length = 120;
  logEvent(st, 'finance', (o.kind === 'auto' ? 'প্রপোজাল প্যাকেজ ' : 'ইনভয়েস ') + inv.no + ' তৈরি — ' + inr(inv.amount) + ' — UPI: ' + UPI_ID);
  return inv;
}
function upiLink(amount, note) {
  return 'upi://pay?pa=' + encodeURIComponent(UPI_ID) + '&pn=' + encodeURIComponent(UPI_NAME) +
    '&am=' + encodeURIComponent(String(amount)) + '&cu=INR&tn=' + encodeURIComponent(String(note || 'Payment').slice(0, 40));
}
function markInvoicePaid(st, invId, ref) {
  const inv = st.invoices.find(x => x.id === invId);
  if (!inv || inv.status === 'paid') return null;
  inv.status = 'paid'; inv.paidAt = now(); inv.paidRef = String(ref || 'UPI').slice(0, 60);
  st.txns.unshift({
    id: 'x' + tid(), type: 'income', amount: inv.amount, status: 'verified',
    source: 'upi', ref: inv.paidRef, note: 'ইনভয়েস ' + inv.no + ' — ' + inv.title.slice(0, 60),
    invoiceId: inv.id, createdAt: now(), verifiedAt: now()
  });
  if (st.txns.length > 300) st.txns.length = 300;
  const t = inv.taskId ? st.tasks.find(x => x.id === inv.taskId) : null;
  if (t) setTaskStatus(st, t, 'paid', 'finance', 'পেমেন্ট ভেরিফায়েড — ' + inr(inv.amount));
  logEvent(st, 'finance', 'পেমেন্ট ভেরিফায়েড ✓ ' + inr(inv.amount) + ' — ইনভয়েস ' + inv.no + ' (আসল টাকা ব্যালেন্সে যোগ হয়েছে)');
  logAudit(st, 'invoice_paid', inv.no + ' ' + inr(inv.amount));
  return inv;
}
function balances(st) {
  let total = 0, today = 0, pending = 0, expenses = 0, earnedAll = 0, withdrawn = 0;
  const tk = todayKey();
  const byDay = {};
  for (const t of st.txns) {
    const d = todayKey(t.createdAt);
    if (!byDay[d]) byDay[d] = 0;
    if (t.type === 'income' && t.status === 'verified') { total += t.amount; byDay[d] += t.amount; earnedAll += t.amount; if (d === tk) today += t.amount; }
    else if (t.type === 'expense' && t.status === 'verified') { total -= t.amount; expenses += t.amount; if (d === tk) today -= t.amount; byDay[d] -= t.amount; }
    else if (t.type === 'withdraw' && t.status === 'verified') { total -= t.amount; withdrawn += t.amount; }
  }
  /* HONESTY FIX: auto invoices for discovered job postings are PROPOSAL
     packages — no real client has agreed to pay, so they must NOT inflate
     the pending balance. Only real manual invoices / store orders count. */
  let propSum = 0, propCount = 0;
  for (const inv of st.invoices) {
    if (inv.status !== 'sent') continue;
    if (inv.kind === 'auto') { propSum += inv.amount; propCount++; }
    else pending += inv.amount;
  }
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = todayKey(now() - i * 86400000);
    days.push({ day: d, amount: byDay[d] || 0 });
  }
  return { total, today, pending, expenses, earnedAll, withdrawn, days, proposals: { count: propCount, sum: propSum }, targetDaily: st.target.daily };
}

/* ============================================================
   RAZORPAY — TEST MODE ONLY. Never counted as real income.
   ============================================================ */
async function rzpCreateOrder(env, st, amount, note) {
  const auth = b64(enc_.encode(RZP_KEY_ID + ':' + RZP_KEY_SECRET));
  const r = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: Math.round(amount * 100), currency: 'INR', receipt: 'test-' + tid(), notes: { note: String(note || '').slice(0, 60), mode: 'TEST' } }),
    signal: AbortSignal.timeout(12000)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.error && d.error.description) || ('HTTP ' + r.status));
  return d;
}
async function rzpVerify(st, orderId, paymentId, signature) {
  const expected = await hmacHex(RZP_KEY_SECRET, orderId + '|' + paymentId);
  if (expected !== String(signature || '').toLowerCase()) return false;
  st.testPays.unshift({ id: 'tp' + tid(), orderId, paymentId, signature: String(signature).slice(0, 24) + '…', at: now(), amount: null });
  if (st.testPays.length > 40) st.testPays.length = 40;
  logEvent(st, 'payment', 'Razorpay TEST পেমেন্ট যাচাই হয়েছে (স্যান্ডবক্স — আসল টাকা নয়, ব্যালেন্সে যোগ হবে না)');
  return true;
}

/* ============================================================
   RATE LIMIT — purely in-memory (zero KV writes per request)
   ============================================================ */
const RL = new Map();
function rateLimit(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const win = Math.floor(now() / 60000);
  const key = win + ':' + ip;
  const c = (RL.get(key) || 0) + 1;
  RL.set(key, c);
  if (RL.size > 500) { for (const k of RL) { if (k.indexOf(win + ':') !== 0) RL.delete(k); } }
  return c <= 90;
}

/* ============================================================
   API ROUTES
   ============================================================ */
async function route(request, env, url) {
  const st = await loadState(env);
  const m = request.method.toUpperCase();
  const cmd = url.pathname.slice(5); // after /api/
  const b = (m === 'POST' || m === 'PUT') ? await body(request) : {};
  let needsSave = false;

  /* ---------- public (no auth) ---------- */
  if (m === 'GET' && cmd === 'health') return J({ ok: true, app: APP, ver: VER, time: now() });
  if (m === 'GET' && cmd === 'pub/config') {
    return J({
      app: APP, ver: VER, upiId: UPI_ID, rzpKeyId: RZP_KEY_ID, rzpMode: 'TEST',
      store: st.store.filter(x => x.active), storeUrl: url.origin + '/store'
    });
  }
  if (m === 'GET' && cmd === 'pub/store') return J({ items: st.store.filter(x => x.active), upiId: UPI_ID });
  if (m === 'POST' && cmd === 'pub/order') {
    const item = st.store.find(x => x.id === b.itemId && x.active);
    if (!item) return J({ error: 'প্রোডাক্ট পাওয়া যায়নি' }, 400);
    if (!b.name || !String(b.name).trim()) return J({ error: 'নাম দিন' }, 400);
    const ord = {
      id: 'o' + tid(), itemId: item.id, itemTitle: item.title, amount: item.price,
      name: String(b.name).slice(0, 60), phone: String(b.phone || '').slice(0, 20),
      ref: String(b.ref || '').slice(0, 60), status: 'pending', createdAt: now()
    };
    st.orders.unshift(ord);
    if (st.orders.length > 100) st.orders.length = 100;
    logEvent(st, 'store', 'নতুন অর্ডার: ' + ord.itemTitle + ' — ' + ord.name + ' (পেমেন্ট যাচাইয়ের অপেক্ষায়)');
    const sv = await saveState(env, st);
    return J({ ok: true, order: { id: ord.id, amount: ord.amount, upiLink: upiLink(ord.amount, 'Store ' + ord.itemTitle.slice(0, 20)), status: ord.status }, saved: sv.saved });
  }

  /* ---------- auth ---------- */
  if (m === 'POST' && cmd === 'auth/login') {
    const phone = String(b.phone || '').trim(), pin = String(b.pin || '').trim();
    const { a } = await loadAuth(env, st); // FRESH — never from a stale blob
    if (phone !== a.phone || !(await verifyPin(env, st, pin))) {
      logAudit(st, 'login_failed', phone.slice(0, 12), false);
      await saveState(env, st, false);
      return J({ error: 'ভুল ফোন বা পিন' }, 401);
    }
    const token = await issueToken(env, st);
    logAudit(st, 'login', 'owner login ok');
    return J({ ok: true, token, phone }); // stateless token — no KV write needed
  }
  if (m === 'POST' && cmd === 'auth/change-pin') {
    if (!(await checkAuth(request, st, env))) return J({ error: 'auth' }, 401);
    if (!(await verifyPin(env, st, b.oldPin))) return J({ error: 'পুরনো পিন ভুল' }, 401);
    const np = String(b.newPin || '').trim();
    if (np.length < 4 || np.length > 10) return J({ error: 'পিন ৪-১০ অক্ষরের হতে হবে' }, 400);
    await setOwnerPin(env, st, np); // dedicated key — races cannot undo it
    logAudit(st, 'pin_change', 'owner PIN updated');
    await saveState(env, st);
    return J({ ok: true });
  }
  if (m === 'POST' && cmd === 'auth/reset-pin') {
    const ak = String(b.adminKey || '').trim();
    let ok = false;
    try { ok = !!env.ADMIN_KEY && ak === env.ADMIN_KEY; } catch (e) { ok = false; }
    if (!ok) { logAudit(st, 'pin_reset_denied', 'wrong admin key', false); await saveState(env, st, false); return J({ error: 'ভুল অ্যাডমিন কী' }, 401); }
    const np = String(b.newPin || '').trim();
    if (np.length < 4 || np.length > 10) return J({ error: 'পিন ৪-১০ অক্ষরের হতে হবে' }, 400);
    await setOwnerPin(env, st, np);
    logAudit(st, 'pin_reset', 'via admin key');
    await saveState(env, st);
    return J({ ok: true });
  }

  /* ---------- everything below needs owner auth ---------- */
  const authed = await checkAuth(request, st, env);
  if (!authed) return J({ error: 'auth' }, 401);

  if (m === 'GET' && cmd === 'state') {
    // read-only — never writes
    const bal = balances(st);
    return J({
      ok: true, ver: VER, rev: st.rev,
      me: { phone: st.owner.phone, name: st.owner.name },
      balances: bal,
      engine: { stopped: st.engine.stopped, autoDiscover: st.engine.autoDiscover, lastTick: st.engine.lastTick, tickCount: st.engine.tickCount, lastOut: st.engine.lastOut, savedAt: st.kv.lastSaveAt },
      kvBudget: { day: st.kv.day, writes: st.kv.writes, skipped: st.kv.skipped, budget: KV_BUDGET, lastError: st.kv.lastError, resetsUtc: '00:00 UTC (ভারতে সকাল ৫:৩০)' },
      ai: { ok: st.ai.ok, model: st.ai.model, calls: st.ai.calls || 0, error: st.ai.error, checkedAt: st.ai.checkedAt },
      agents: AGENTS_DEF.map(a => {
        const r = st.agents[a.id];
        return { id: a.id, name: a.name, bn: a.bn, role: a.role, status: r.status, enabled: r.enabled, stats: r.stats, log: (r.log || []).slice(0, 6) };
      }),
      tasks: st.tasks.slice(0, 60),
      statusNames: STATUS_BN,
      events: st.events.slice(0, 40),
      invoices: st.invoices.slice(0, 40),
      txns: st.txns.slice(0, 40),
      withdrawals: (st.withdrawals || []).slice(0, 30),
      testPays: st.testPays.slice(0, 10),
      orders: st.orders.slice(0, 20),
      store: st.store,
      target: st.target,
      webhook: { secret: st.webhook.secret },
      legacyNote: st.legacyNote,
      upiId: UPI_ID, rzpMode: 'TEST', rzpKeyId: RZP_KEY_ID
    });
  }

  /* ---------- engine controls ---------- */
  if (m === 'POST' && cmd === 'engine/tick') {
    const out = await engineTick(env, st, 'manual');
    const sv = await saveState(env, st);
    return J({ ok: true, out, saved: sv.saved, kvBudget: { writes: st.kv.writes, skipped: st.kv.skipped } });
  }
  if (m === 'POST' && cmd === 'engine/control') {
    const act = String(b.action || '');
    if (act === 'pause') { st.engine.stopped = true; logEvent(st, 'engine', 'ইঞ্জিন থামানো হয়েছে (মালিক)'); }
    else if (act === 'resume') { st.engine.stopped = false; logEvent(st, 'engine', 'ইঞ্জিন আবার চালু (মালিক)'); }
    else if (act === 'autodiscover') { st.engine.autoDiscover = !!b.value; logEvent(st, 'engine', 'অটো-ডিসকভার ' + (b.value ? 'চালু' : 'বন্ধ')); }
    else if (act === 'emergency') {
      st.engine.stopped = true;
      for (const id in st.agents) st.agents[id].enabled = false;
      logEvent(st, 'engine', '🛑 ইমার্জেন্সি স্টপ — সব এজেন্ট থামানো হয়েছে');
      logAudit(st, 'emergency_stop', 'all agents disabled');
    } else if (act === 'restart') {
      st.engine.stopped = false;
      for (const id in st.agents) st.agents[id].enabled = true;
      logEvent(st, 'engine', 'সব এজেন্ট আবার চালু (মালিক)');
    } else return J({ error: 'unknown action' }, 400);
    logAudit(st, 'engine_' + act, '');
    const sv = await saveState(env, st);
    return J({ ok: true, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'agents/toggle') {
    const a = st.agents[String(b.id || '')];
    if (!a) return J({ error: 'agent not found' }, 404);
    a.enabled = !!b.enabled;
    logEvent(st, 'agent', a.name + ' ' + (a.enabled ? 'চালু' : 'বন্ধ') + ' করা হয়েছে (মালিক)');
    logAudit(st, 'agent_toggle', a.id + '=' + a.enabled);
    const sv = await saveState(env, st);
    return J({ ok: true, enabled: a.enabled, saved: sv.saved });
  }

  /* ---------- task decisions (human-in-the-loop) ---------- */
  if (m === 'POST' && cmd === 'tasks/approve') {
    const t = st.tasks.find(x => x.id === b.id);
    if (!t) return J({ error: 'task not found' }, 404);
    if (t.status !== 'awaiting_approval') return J({ error: 'এই কাজটি এখন অনুমোদনের অপেক্ষায় নেই' }, 400);
    setTaskStatus(st, t, 'delivered_ready', 'owner', 'মালিক অনুমোদন দিয়েছে ✓ — প্রপোজালের পথে');
    logEvent(st, 'task', 'মালিক অনুমোদন দিয়েছে: ' + t.title.slice(0, 60));
    logAudit(st, 'task_approve', t.id);
    // create proposal package right away — becomes pending money ONLY when a real client pays UPI
    const inv = createInvoice(st, { title: 'ডেলিভারেবল: ' + t.title.slice(0, 90), amount: t.price || TASK_PRICE[t.agentType] || 199, taskId: t.id, buyer: t.company || '', note: t.source || '', kind: 'auto' });
    t.invoiceId = inv.id;
    setTaskStatus(st, t, 'payment_pending', 'delivery', 'প্রপোজাল ' + inv.no + ' তৈরি — ক্লায়েন্টে সাবমিট করুন → UPI পেমেন্ট → “টাকা পেয়েছি”');
    st.agents.delivery.stats.delivered++;
    const sv = await saveState(env, st);
    return J({ ok: true, invoice: { id: inv.id, no: inv.no, amount: inv.amount, upiLink: inv.upiLink }, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'tasks/reject') {
    const t = st.tasks.find(x => x.id === b.id);
    if (!t) return J({ error: 'task not found' }, 404);
    setTaskStatus(st, t, 'rejected', 'owner', 'মালিক বাতিল করেছে' + (b.reason ? ' — ' + String(b.reason).slice(0, 60) : ''));
    logEvent(st, 'task', 'মালিক কাজ বাতিল করেছে: ' + t.title.slice(0, 60));
    logAudit(st, 'task_reject', t.id);
    const sv = await saveState(env, st);
    return J({ ok: true, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'tasks/reject-all-pending') {
    // owner bulk action: clear all awaiting_approval tasks at once
    let n = 0;
    for (const t of st.tasks) {
      if (t.status === 'awaiting_approval') { setTaskStatus(st, t, 'rejected', 'owner', 'মালিক একসাথে সব বাতিল করেছে'); n++; }
    }
    logEvent(st, 'task', 'মালিক ' + n + 'টি অপেক্ষমাণ কাজ একসাথে বাতিল করেছে — পাইপলাইন খালি, নতুন কাজ আসবে');
    logAudit(st, 'task_reject_all', String(n));
    const sv = await saveState(env, st);
    return J({ ok: true, count: n, saved: sv.saved });
  }

  /* ---------- invoices & ledger (real money path) ---------- */
  if (m === 'POST' && cmd === 'invoice/create') {
    const amount = Math.max(1, Math.round(Number(b.amount) || 0));
    if (!amount) return J({ error: 'পরিমাণ (₹) দিন' }, 400);
    const inv = createInvoice(st, { title: String(b.title || 'সার্ভিস').slice(0, 120), amount, buyer: String(b.buyer || '').slice(0, 80), note: String(b.note || '').slice(0, 120), kind: 'manual' });
    const sv = await saveState(env, st);
    return J({ ok: true, invoice: inv, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'invoice/mark-paid') {
    const inv = markInvoicePaid(st, String(b.id || ''), String(b.ref || 'UPI'));
    if (!inv) return J({ error: 'ইনভয়েস পাওয়া যায়নি বা ইতিমধ্যে পরিশোধিত' }, 400);
    const sv = await saveState(env, st);
    return J({ ok: true, invoice: inv, balances: balances(st), saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'invoice/cancel') {
    const inv = st.invoices.find(x => x.id === b.id);
    if (!inv || inv.status === 'paid') return J({ error: 'বাতিল করা যাবে না' }, 400);
    inv.status = 'canceled';
    logEvent(st, 'finance', 'ইনভয়েস ' + inv.no + ' বাতিল (মালিক)');
    const sv = await saveState(env, st);
    return J({ ok: true, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'txn/expense') {
    const amount = Math.max(1, Math.round(Number(b.amount) || 0));
    if (!amount) return J({ error: 'পরিমাণ দিন' }, 400);
    st.txns.unshift({ id: 'x' + tid(), type: 'expense', amount, status: 'verified', source: 'manual', ref: '', note: String(b.note || 'খরচ').slice(0, 80), createdAt: now(), verifiedAt: now() });
    logEvent(st, 'finance', 'খরচ যোগ হয়েছে: ' + inr(amount) + ' — ' + String(b.note || '').slice(0, 50));
    const sv = await saveState(env, st);
    return J({ ok: true, balances: balances(st), saved: sv.saved });
  }

  /* ---------- withdraw → bank (real path: UPI is bank-linked) ---------- */
  if (m === 'POST' && cmd === 'withdraw') {
    const amount = Math.max(1, Math.round(Number(b.amount) || 0));
    if (!amount) return J({ error: 'পরিমাণ (₹) দিন' }, 400);
    const bal = balances(st);
    if (amount > bal.total) return J({ error: 'ব্যালেন্স যথেষ্ট নয় — উপলব্ধ ' + inr(bal.total) }, 400);
    st.withdrawals = st.withdrawals || [];
    const wd = {
      id: 'w' + tid(), amount, method: 'upi-to-bank', upi: UPI_ID,
      status: 'recorded', note: String(b.note || 'ব্যাংকে ট্রান্সফার').slice(0, 80),
      createdAt: now()
    };
    st.withdrawals.unshift(wd);
    if (st.withdrawals.length > 60) st.withdrawals.length = 60;
    st.txns.unshift({ id: 'x' + tid(), type: 'withdraw', amount, status: 'verified', source: 'upi-to-bank', ref: wd.id, note: 'ব্যাংকে তোলা — ' + UPI_ID, createdAt: now(), verifiedAt: now() });
    if (st.txns.length > 300) st.txns.length = 300;
    logEvent(st, 'finance', '🏦 ব্যাংকে তোলা রেকর্ড: ' + inr(amount) + ' → ' + UPI_ID + ' (UPI ব্যাংক-লিংকড — পেমেন্ট সরাসরি ব্যাংক অ্যাকাউন্টে যায়)');
    logAudit(st, 'withdraw', inr(amount));
    const sv = await saveState(env, st);
    return J({ ok: true, withdrawal: wd, balances: balances(st), saved: sv.saved });
  }

  /* ---------- razorpay TEST sandbox ---------- */
  if (m === 'POST' && cmd === 'payments/order') {
    try {
      const amount = Math.max(1, Math.round(Number(b.amount) || 1));
      const ord = await rzpCreateOrder(env, st, amount, b.note);
      return J({ ok: true, testMode: true, orderId: ord.id, amount, keyId: RZP_KEY_ID, note: 'TEST MODE — প্রকৃত টাকা নয়; আসল পেমেন্টের জন্য UPI ইনভয়েস ব্যবহার করুন' });
    } catch (e) { return J({ error: String((e && e.message) || e).slice(0, 160), testMode: true }, 502); }
  }
  if (m === 'POST' && cmd === 'payments/verify') {
    const okSig = await rzpVerify(st, String(b.orderId || ''), String(b.paymentId || ''), String(b.signature || ''));
    if (!okSig) { await saveState(env, st, false); return J({ error: 'সিগনেচার যাচাই ব্যর্থ', testMode: true }, 400); }
    const sv = await saveState(env, st);
    return J({ ok: true, testMode: true, note: 'TEST পেমেন্ট যাচাই হয়েছে — এটি স্যান্ডবক্স টাকা, ব্যালেন্সে যোগ হয়নি', saved: sv.saved });
  }

  /* ---------- store management ---------- */
  if (m === 'POST' && cmd === 'store/save') {
    if (b.item && b.item.id) {
      const it = st.store.find(x => x.id === b.item.id);
      if (it) { it.title = String(b.item.title || it.title).slice(0, 80); it.desc = String(b.item.desc || it.desc).slice(0, 140); it.price = Math.max(1, Math.round(Number(b.item.price) || it.price)); it.active = b.item.active !== false; }
    } else if (b.item) {
      st.store.push({ id: 's' + tid(), title: String(b.item.title || '').slice(0, 80), desc: String(b.item.desc || '').slice(0, 140), price: Math.max(1, Math.round(Number(b.item.price) || 99)), active: true });
    }
    logEvent(st, 'store', 'স্টোর আপডেট হয়েছে (মালিক)');
    const sv = await saveState(env, st);
    return J({ ok: true, saved: sv.saved });
  }
  if (m === 'POST' && cmd === 'order/verify') {
    const ord = st.orders.find(x => x.id === b.id);
    if (!ord) return J({ error: 'order not found' }, 404);
    if (ord.status === 'paid') return J({ error: 'already paid' }, 400);
    ord.status = 'paid'; ord.paidAt = now(); ord.paidRef = String(b.ref || 'UPI').slice(0, 60);
    st.txns.unshift({ id: 'x' + tid(), type: 'income', amount: ord.amount, status: 'verified', source: 'upi', ref: ord.paidRef, note: 'স্টোর অর্ডার — ' + ord.itemTitle.slice(0, 50) + ' (' + ord.name + ')', createdAt: now(), verifiedAt: now() });
    logEvent(st, 'store', 'স্টোর অর্ডার পেমেন্ট ভেরিফায়েড ✓ ' + inr(ord.amount) + ' — ' + ord.itemTitle.slice(0, 40));
    logAudit(st, 'order_verified', ord.id);
    const sv = await saveState(env, st);
    return J({ ok: true, balances: balances(st), saved: sv.saved });
  }

  /* ---------- settings ---------- */
  if (m === 'POST' && cmd === 'settings') {
    if (b.target && Number(b.target.daily) > 0) st.target.daily = Math.min(1000000, Math.round(Number(b.target.daily)));
    logAudit(st, 'settings', 'target=' + st.target.daily);
    const sv = await saveState(env, st);
    return J({ ok: true, target: st.target, saved: sv.saved });
  }
  if (m === 'GET' && cmd === 'security') {
    return J({ audit: st.audit.slice(0, 30), webhookSecretSet: !!st.webhook.secret });
  }
  if (m === 'POST' && cmd === 'security/reveal-webhook') {
    if (!(await verifyPin(env, st, b.pin))) { logAudit(st, 'webhook_reveal_denied', 'wrong pin', false); return J({ error: 'ভুল পিন' }, 401); }
    return J({ secret: st.webhook.secret });
  }
  if (m === 'GET' && cmd === 'export/txns.csv') {
    const rows = ['date,type,amount,status,source,ref,note'];
    for (const t of st.txns) rows.push([new Date(t.createdAt).toISOString(), t.type, t.amount, t.status, t.source, '"' + String(t.ref || '').replace(/"/g, "'") + '"', '"' + String(t.note || '').replace(/"/g, "'") + '"'].join(','));
    return new Response(rows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="txns.csv"' } });
  }

  /* ---------- webhook inbound (HMAC-verified, real money only if owner accepts) ---------- */
  if (m === 'POST' && cmd === 'webhook/inbound') {
    const sig = request.headers.get('X-Signature') || '';
    const raw = JSON.stringify(b);
    const expected = await hmacHex(st.webhook.secret, raw);
    if (sig !== expected) return J({ error: 'bad signature' }, 401);
    if (b.type === 'income' && Number(b.amount) > 0) {
      st.txns.unshift({ id: 'x' + tid(), type: 'income', amount: Math.round(Number(b.amount)), status: 'pending', source: String(b.source || 'webhook').slice(0, 20), ref: String(b.ref || '').slice(0, 60), note: String(b.note || '').slice(0, 100), createdAt: now(), verifiedAt: null });
      logEvent(st, 'finance', 'ওয়েবহুক ইনকাম (পেন্ডিং): ' + inr(b.amount) + ' — মালিক নিশ্চিত করলে ভেরিফায়েড হবে');
    }
    const sv = await saveState(env, st);
    return J({ ok: true, saved: sv.saved });
  }

  return J({ error: 'not found', cmd }, 404);
}

/* ============================================================
   WORKER ENTRY
   ============================================================ */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Signature' } });
    }
    try {
      if (url.pathname === '/api/health') return J({ ok: true, app: APP, ver: VER, time: now() });
      if (url.pathname === '/store' || url.pathname === '/store/') return htmlResp(STORE_PAGE);
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain' } });
      if (url.pathname.startsWith('/api/')) return await route(request, env, url);

      // owner dashboard
      const st = await loadState(env);
      if (!rateLimit(request)) return J({ error: 'Too many requests' }, 429);
      // "deploy হলেই AI কাজ শুরু": if engine idle > 10 min, kick a cycle in background
      if (st.engine.lastTick && (now() - st.engine.lastTick) > 600000 && !st.engine.stopped && ctx) {
        ctx.waitUntil((async () => {
          try { await engineTick(env, st, 'auto'); await saveState(env, st); } catch (e) { /* honest: keep going next tick */ }
        })());
      }
      return htmlResp(PAGE);
    } catch (e) {
      return J({ error: (e && e.message) || 'server error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        const st = await loadState(env);
        const out = await engineTick(env, st, 'cron');
        // ONE save per cron tick (KV write budget safe)
        logEvent(st, 'engine', 'স্বয়ংক্রিয় সাইকেল: ' + (out.discovered || 0) + ' খোঁজা, ' + (out.assigned || 0) + ' বরাদ্দ, ' + (out.executed || 0) + ' সম্পাদিত, ' + (out.qcd || 0) + ' QC, ' + (out.invoices || 0) + ' প্রপোজাল');
        await saveState(env, st);
      } catch (e) { /* never crash cron */ }
    })());
  }
};

/* ============================================================
   FRONTEND — owner dashboard (single page, mobile-first).
   NOTE: client code avoids backticks/${ so this server-side
   template literal stays safe. No navigation, no reloads, no
   forms — everything is fetch + DOM (fixes mobile "exits").
   ============================================================ */
const PAGE = `<!doctype html>
<html lang="bn">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#060a14">
<title>Power Income AI — Command Center</title>
<!-- fonts: system only — NO external stylesheet (render-blocking font links kept the screen blank/dark on slow mobile networks; system Bengali fonts render instantly) -->
<style>
*{margin:0;padding:0;box-sizing:border-box}
[hidden]{display:none!important}
:root{
  --bg:#060a14;--pan:rgba(255,255,255,.05);--pan2:rgba(255,255,255,.02);
  --ln:rgba(255,255,255,.09);--tx:#eef2ff;--mu:#93a0c4;
  --vio:#7c5cff;--vio2:#a394ff;--cyn:#22d3ee;--grn:#34d399;--red:#fb7185;--amb:#fbbf24;--blu:#60a5fa;
  --r:20px;
}
html{-webkit-text-size-adjust:100%}
/* FIX(scroll): overflow-x:hidden on BOTH html+body turns body into a nested
   scroll container on mobile Chrome/Safari — touch scrolling dies. The value
   "clip" clips sideways overflow WITHOUT creating a scroll container. */
html{overflow-x:clip}
@supports not (overflow: clip){html{overflow-x:hidden}}
body{
  font-family:'Hind Siliguri','Noto Sans Bengali','Noto Sans Bengali UI',-apple-system,'Segoe UI',system-ui,sans-serif;
  background:
    radial-gradient(1000px 520px at 88% -10%,rgba(124,92,255,.17),transparent 60%),
    radial-gradient(800px 460px at -14% 24%,rgba(34,211,238,.10),transparent 55%),
    radial-gradient(900px 500px at 50% 115%,rgba(52,211,153,.09),transparent 55%),
    var(--bg);
  color:var(--tx);min-height:100vh;min-height:100dvh;
  -webkit-tap-highlight-color:transparent;overscroll-behavior-y:contain;
}
button{font-family:inherit;cursor:pointer;border:none;background:none;color:inherit}
input,select,textarea{font-family:inherit;font-size:16px;width:100%;background:rgba(255,255,255,.06);border:1px solid var(--ln);color:var(--tx);border-radius:13px;padding:12px 14px;outline:none;-webkit-appearance:none;appearance:none}
input:focus{border-color:var(--vio);box-shadow:0 0 0 3px rgba(124,92,255,.18)}
::placeholder{color:#5c6a92}
a{color:var(--cyn);text-decoration:none}
.num{font-family:'Inter','Segoe UI','Hind Siliguri',system-ui,sans-serif;font-variant-numeric:tabular-nums}

/* ---------- login ---------- */
#login{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:22px}
.lg{width:100%;max-width:420px;background:linear-gradient(180deg,rgba(255,255,255,.07),rgba(255,255,255,.02));border:1px solid var(--ln);border-radius:26px;padding:32px 26px;box-shadow:0 30px 90px rgba(0,0,0,.6);position:relative;overflow:hidden}
.lg::before{content:"";position:absolute;inset:-40% 55% 55% -45%;background:radial-gradient(closest-side,rgba(124,92,255,.28),transparent);pointer-events:none}
.lglogo{width:64px;height:64px;border-radius:19px;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,var(--vio),#4f46e5 55%,var(--cyn));font-family:'Inter';font-weight:800;font-size:20px;color:#fff;box-shadow:0 14px 34px rgba(124,92,255,.45)}
.lg h1{font-size:21px;text-align:center}
.lg .sub{text-align:center;color:var(--mu);font-size:13px;margin:6px 0 22px;line-height:1.6}
.fld{margin-bottom:13px}
.fld label{display:block;font-size:12.5px;color:var(--mu);margin-bottom:6px}
.lgerr{color:var(--red);font-size:12.5px;min-height:18px;margin:4px 0 8px;text-align:center}
.linky{display:block;text-align:center;color:var(--mu);font-size:12px;margin-top:14px;cursor:pointer;text-decoration:underline}

/* ---------- buttons / chips ---------- */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;border-radius:13px;padding:12px 18px;font-size:14px;font-weight:700;transition:.15s;min-height:44px}
.btn.p{background:linear-gradient(135deg,var(--vio),#4f46e5);color:#fff;box-shadow:0 8px 22px rgba(124,92,255,.35)}
.btn.p:active{transform:scale(.97)}
.btn.g{background:var(--pan);border:1px solid var(--ln);color:var(--tx)}
.btn.gr{background:linear-gradient(135deg,var(--grn),#0ea5e9 140%);color:#05231b}
.btn.rd{background:linear-gradient(135deg,var(--red),#dc2626);color:#fff}
.btn.sm{padding:8px 13px;font-size:12.5px;border-radius:11px;min-height:38px}
.btn:disabled{opacity:.45;cursor:not-allowed}
.chip{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:700;padding:4px 10px;border-radius:999px;border:1px solid var(--ln);background:var(--pan2);white-space:nowrap}
.chip.grn{color:var(--grn);border-color:rgba(52,211,153,.4);background:rgba(52,211,153,.1)}
.chip.amb{color:var(--amb);border-color:rgba(251,191,36,.4);background:rgba(251,191,36,.1)}
.chip.red{color:var(--red);border-color:rgba(251,113,133,.4);background:rgba(251,113,133,.1)}
.chip.blu{color:var(--blu);border-color:rgba(96,165,250,.4);background:rgba(96,165,250,.1)}
.chip.vio{color:var(--vio2);border-color:rgba(124,92,255,.45);background:rgba(124,92,255,.12)}
.chip.mut{color:var(--mu)}

/* ---------- shell ---------- */
#app{max-width:1080px;margin:0 auto;padding:0 14px calc(86px + env(safe-area-inset-bottom))}
header.top{position:sticky;top:0;z-index:50;margin:0 -14px 14px;padding:11px 16px 9px;background:linear-gradient(180deg,rgba(6,10,20,.97) 65%,rgba(6,10,20,.72));backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid rgba(255,255,255,.06)}
.trow{display:flex;align-items:center;gap:10px;max-width:1080px;margin:0 auto}
.lgo{width:38px;height:38px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,var(--vio),#4f46e5 55%,var(--cyn));font-family:'Inter';font-weight:800;font-size:13px;color:#fff;flex-shrink:0;box-shadow:0 6px 16px rgba(124,92,255,.4)}
.bn1{font-weight:700;font-size:14.5px;line-height:1.15;white-space:nowrap}
.bn2{font-size:10.5px;color:var(--mu)}
.sp{flex:1}
.live{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--grn);font-weight:700;letter-spacing:1px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--grn);animation:pu 1.7s infinite}
@keyframes pu{0%{box-shadow:0 0 0 0 rgba(52,211,153,.55)}70%{box-shadow:0 0 0 8px rgba(52,211,153,0)}100%{box-shadow:0 0 0 0 rgba(52,211,153,0)}}
.dot.red{background:var(--red);animation:none}

/* ---------- tabs panel ---------- */
.panel{animation:fade .25s ease}
@keyframes fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.sect{margin-bottom:14px}
.card{background:linear-gradient(180deg,var(--pan),var(--pan2));border:1px solid var(--ln);border-radius:var(--r);padding:16px;min-width:0}
.card h3{font-size:12px;color:var(--mu);font-weight:700;letter-spacing:.6px;margin-bottom:10px;text-transform:uppercase}
.muted{color:var(--mu);font-size:12.5px;line-height:1.65}
.rowline{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}

/* ---------- balance cards (THE 3) ---------- */
.bals{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:640px){.bals{grid-template-columns:repeat(3,1fr)}}
.bal{position:relative;border-radius:22px;padding:18px;overflow:hidden;border:1px solid rgba(255,255,255,.1)}
.bal .t{font-size:12px;font-weight:700;letter-spacing:.5px;display:flex;align-items:center;gap:7px}
.bal .v{font-family:'Inter';font-size:30px;font-weight:800;margin-top:8px;letter-spacing:-.5px}
.bal .d{font-size:11px;margin-top:6px;opacity:.85}
.bal.total{background:linear-gradient(135deg,rgba(124,92,255,.28),rgba(79,70,229,.12) 60%,rgba(34,211,238,.10));}
.bal.total .v{color:#c9bdff}
.bal.today{background:linear-gradient(135deg,rgba(52,211,153,.24),rgba(14,165,233,.10) 65%);}
.bal.today .v{color:#7ceec3}
.bal.pend{background:linear-gradient(135deg,rgba(251,191,36,.20),rgba(251,113,133,.10) 65%);}
.bal.pend .v{color:#ffd98a}
.bal .glow{position:absolute;inset:-50% -30% auto auto;width:190px;height:190px;border-radius:50%;background:radial-gradient(closest-side,rgba(255,255,255,.10),transparent);pointer-events:none}

/* ---------- stats strip ---------- */
.stats{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
@media(min-width:640px){.stats{grid-template-columns:repeat(4,1fr)}}
.stat{background:var(--pan2);border:1px solid var(--ln);border-radius:15px;padding:11px 13px}
.stat .k{font-size:10.5px;color:var(--mu);font-weight:700;letter-spacing:.4px}
.stat .val{font-size:15px;font-weight:700;margin-top:4px}

/* ---------- chart ---------- */
.chart{width:100%;height:130px;display:block}
.chart-cap{font-size:11px;color:var(--mu);margin-top:8px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}

/* ---------- target ---------- */
.tgt-bar{height:10px;border-radius:99px;background:rgba(255,255,255,.07);overflow:hidden;margin-top:9px}
.tgt-fill{height:100%;border-radius:99px;background:linear-gradient(90deg,var(--grn),var(--cyn));transition:width .6s ease}

/* ---------- quick actions ---------- */
.qa{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media(min-width:640px){.qa{grid-template-columns:repeat(4,1fr)}}

/* ---------- work types (what the browser-AI can do) ---------- */
.wt{display:grid;grid-template-columns:1fr 1fr;gap:9px}
@media(min-width:640px){.wt{grid-template-columns:repeat(5,1fr)}}
.wi{background:var(--pan2);border:1px solid var(--ln);border-radius:14px;padding:10px 11px}
.wi .ic{font-size:17px;line-height:1}
.wi .nm{font-weight:700;font-size:12.3px;margin-top:5px;line-height:1.35}
.wi .ds{font-size:10.5px;color:var(--mu);margin-top:3px;line-height:1.5}

/* ---------- feed ---------- */
.feed{display:flex;flex-direction:column;gap:0;max-height:340px;overflow-y:auto}
.fitem{display:flex;gap:10px;padding:9px 2px;border-bottom:1px dashed rgba(255,255,255,.06)}
.fitem:last-child{border-bottom:none}
.fico{width:30px;height:30px;border-radius:10px;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:13px;background:var(--pan);border:1px solid var(--ln)}
.fitem .fm{font-size:12.8px;line-height:1.5}
.fitem .ft{font-size:10.5px;color:var(--mu);margin-top:2px}

/* ---------- agents ---------- */
.ag-grid{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:700px){.ag-grid{grid-template-columns:1fr 1fr}}
.ag{background:linear-gradient(180deg,var(--pan),var(--pan2));border:1px solid var(--ln);border-radius:18px;padding:14px}
.ag .hd{display:flex;align-items:center;gap:10px}
.agic{width:40px;height:40px;border-radius:13px;background:linear-gradient(135deg,rgba(124,92,255,.3),rgba(34,211,238,.15));border:1px solid rgba(124,92,255,.3);display:flex;align-items:center;justify-content:center;font-size:17px;flex-shrink:0}
.ag .nm{font-weight:700;font-size:14px}
.ag .rl{font-size:11px;color:var(--mu);line-height:1.45}
.ag .strow{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}
.aglog{margin-top:10px;background:rgba(0,0,0,.25);border:1px solid var(--ln);border-radius:12px;padding:9px 11px;font-size:11px;color:var(--mu);line-height:1.7;max-height:120px;overflow-y:auto}

/* ---------- tasks ---------- */
.tk{border:1px solid var(--ln);border-radius:16px;padding:13px;background:var(--pan2);margin-bottom:11px}
.tk .ttl{font-weight:700;font-size:13.5px;line-height:1.5}
.tk .src{font-size:11px;color:var(--mu);margin-top:4px;line-height:1.5}
.tk .met{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}
.dlv{margin-top:10px;background:rgba(0,0,0,.28);border:1px solid var(--ln);border-radius:12px;padding:10px 12px;font-size:12px;line-height:1.7;white-space:pre-wrap;max-height:240px;overflow-y:auto}
.filters{display:flex;gap:7px;overflow-x:auto;padding-bottom:4px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.filters::-webkit-scrollbar{display:none}
.fch{flex:0 0 auto;padding:7px 13px;border-radius:999px;background:var(--pan2);border:1px solid var(--ln);color:var(--mu);font-size:12px;font-weight:700;cursor:pointer}
.fch.on{background:linear-gradient(135deg,var(--vio),#4f46e5);color:#fff;border-color:transparent}

/* ---------- money ---------- */
.inv{border:1px solid var(--ln);border-radius:16px;padding:13px;background:var(--pan2);margin-bottom:11px}
.inv .hd{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;flex-wrap:wrap}
.inv .amt{font-family:'Inter';font-weight:800;font-size:18px}
.actrow{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.tx{display:flex;justify-content:space-between;gap:10px;padding:9px 2px;border-bottom:1px dashed rgba(255,255,255,.06);font-size:12.8px}
.tx:last-child{border:none}
.tx .n{line-height:1.5}
.tx .s{font-size:10.5px;color:var(--mu);margin-top:2px}
.tx .a{font-family:'Inter';font-weight:800;white-space:nowrap}
.a.in{color:var(--grn)}.a.ex{color:var(--red)}.a.ts{color:var(--mu)}

/* ---------- bottom nav ---------- */
nav.tabs{position:fixed;left:0;right:0;bottom:0;z-index:60;background:rgba(8,12,24,.92);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-top:1px solid rgba(255,255,255,.08);padding:7px 8px calc(7px + env(safe-area-inset-bottom));display:flex}
nav.tabs .ti{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;padding:7px 2px;border-radius:14px;color:var(--mu);font-size:10.5px;font-weight:700;min-height:52px;justify-content:center;transition:.15s}
nav.tabs .ti svg{width:21px;height:21px}
nav.tabs .ti.on{color:#fff;background:linear-gradient(135deg,rgba(124,92,255,.30),rgba(34,211,238,.14));box-shadow:inset 0 0 0 1px rgba(124,92,255,.35)}

/* ---------- toast / modal / banner ---------- */
#toast{position:fixed;left:50%;bottom:calc(84px + env(safe-area-inset-bottom));transform:translateX(-50%) translateY(20px);background:#151b30;border:1px solid rgba(124,92,255,.4);color:var(--tx);padding:11px 18px;border-radius:14px;font-size:13px;z-index:99;opacity:0;pointer-events:none;transition:.25s;max-width:88vw;text-align:center;box-shadow:0 14px 40px rgba(0,0,0,.5)}
#toast.on{opacity:1;transform:translateX(-50%) translateY(0)}
.mback{position:fixed;inset:0;background:rgba(3,5,10,.7);backdrop-filter:blur(4px);z-index:80;display:flex;align-items:flex-end;justify-content:center;padding:16px}
@media(min-width:640px){.mback{align-items:center}}
.mcard{width:100%;max-width:460px;background:#0c1122;border:1px solid var(--ln);border-radius:22px;padding:20px;max-height:82dvh;overflow-y:auto;animation:fade .2s ease}
.mcard h4{font-size:16px;margin-bottom:12px}
.banner{border-radius:14px;padding:11px 14px;font-size:12.3px;line-height:1.7;margin-bottom:13px}
.bn-amb{border:1px solid rgba(251,191,36,.35);background:rgba(251,191,36,.07);color:#fcd34d}
.bn-red{border:1px solid rgba(251,113,133,.4);background:rgba(251,113,133,.08);color:#fda4af}
.bn-grn{border:1px solid rgba(52,211,153,.35);background:rgba(52,211,153,.07);color:#6ee7b7}
.bn-blu{border:1px solid rgba(96,165,250,.35);background:rgba(96,165,250,.07);color:#93c5fd}
.sk{background:linear-gradient(90deg,rgba(255,255,255,.05),rgba(255,255,255,.11),rgba(255,255,255,.05));background-size:200% 100%;animation:sh 1.2s infinite;border-radius:12px}
@keyframes sh{0%{background-position:200% 0}100%{background-position:-200% 0}}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
</style>
</head>
<body>
<noscript><div style="background:#ff5d73;color:#fff;padding:14px;text-align:center;font-family:sans-serif">এই অ্যাপে JavaScript চালু করুন (ব্রাউজার সেটিংস থেকে) — নইলে লগইন করা যাবে না।</div></noscript>

<!-- LOGIN -->
<div id="login">
  <div class="lg">
    <div class="lglogo">PI</div>
    <h1>Power Income AI</h1>
    <p class="sub">মালিকের কমান্ড সেন্টার — একটাই ওয়েবসাইট, একটাই মালিক (আপনি)<br>১০টি AI এজেন্ট + রিয়েল টাইম ব্যালেন্স + আসল UPI পেমেন্ট</p>
    <div class="fld"><label>ফোন নম্বর</label><input id="lg-phone" inputmode="numeric" autocomplete="tel" placeholder="9101951141"></div>
    <div class="fld"><label>পিন</label><input id="lg-pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="••••••"></div>
    <div class="lgerr" id="lg-err"></div>
    <button class="btn p" id="lg-btn" style="width:100%">প্রবেশ করুন</button>
    <span class="linky" id="lg-forgot">পিন ভুলে গেছেন? (অ্যাডমিন কী দিয়ে রিসেট)</span>
  </div>
</div>

<!-- APP -->
<div id="app" hidden>
  <header class="top">
    <div class="trow">
      <div class="lgo">PI</div>
      <div style="min-width:0">
        <div class="bn1">Power Income AI</div>
        <div class="bn2" id="hd-sub">Command Center • v3</div>
      </div>
      <div class="sp"></div>
      <div class="live" id="hd-live"><span class="dot"></span>LIVE</div>
    </div>
  </header>

  <div id="off-banner" class="banner bn-red" hidden>সংযোগ সমস্যা — ডেটা রিফ্রেশ হচ্ছে না। আবার চেষ্টা করা হচ্ছে…</div>

  <!-- ============ HOME ============ -->
  <section class="panel" id="p-home">
    <div class="bals sect">
      <div class="bal total"><div class="glow"></div>
        <div class="t">💰 টোটাল ব্যালেন্স</div>
        <div class="v num" id="b-total">₹0</div>
        <div class="d">ভেরিফায়েড পেমেন্ট − খরচ − ব্যাংকে তোলা</div>
      </div>
      <div class="bal today"><div class="glow"></div>
        <div class="t">📅 আজকের ব্যালেন্স</div>
        <div class="v num" id="b-today">₹0</div>
        <div class="d">আজ (ভারতীয় সময়) ভেরিফায়েড আয় − খরচ</div>
      </div>
      <div class="bal pend"><div class="glow"></div>
        <div class="t">⏳ পেন্ডিং ব্যালেন্স</div>
        <div class="v num" id="b-pend">₹0</div>
        <div class="d">রিয়েল ইনভয়েস/অর্ডার — পেমেন্ট বাকি</div>
      </div>
    </div>

    <div class="banner bn-amb" id="bn-test">Razorpay সংযুক্ত আছে <b>TEST মোডে</b> (স্যান্ডবক্স — প্রকৃত টাকা নয়)। <b>আসল টাকার পথ</b>: ইনভয়েসের UPI লিংক → ক্লায়েন্ট সরাসরি <b id="bn-upi">UPI</b>-তে পে করে → আপনি নিশ্চিত করলে ব্যালেন্স বাড়ে।</div>
    <div class="banner bn-red" id="bn-stop" hidden>🛑 ইমার্জেন্সি স্টপ সক্রিয় — সব এজেন্ট থেমে আছে। সেটিংস → ইঞ্জিন রিস্টার্ট দিন।</div>
    <div class="banner bn-blu" id="bn-kv" hidden></div>

    <div class="card sect">
      <h3>সিস্টেম স্ট্যাটাস</h3>
      <div class="stats">
        <div class="stat"><div class="k">ইঞ্জিন</div><div class="val" id="s-engine">—</div></div>
        <div class="stat"><div class="k">এক্টিভ এজেন্ট</div><div class="val" id="s-agents">—</div></div>
        <div class="stat"><div class="k">পাইপলাইনে কাজ</div><div class="val" id="s-tasks">—</div></div>
        <div class="stat"><div class="k">AI মডেল</div><div class="val" id="s-ai">—</div></div>
      </div>
      <div class="muted" style="margin-top:9px" id="s-lasttick"></div>
    </div>

    <div class="card sect">
      <h3>আয়ের গ্রাফ — গত ১৪ দিন (ভেরিফায়েড)</h3>
      <svg class="chart" id="chart" viewBox="0 0 700 130" preserveAspectRatio="none"></svg>
      <div class="chart-cap"><span>প্রতিদিনের ভেরিফায়েড আয় − খরচ</span><span id="chart-max"></span></div>
    </div>

    <div class="card sect">
      <h3>দৈনিক টার্গেট (শুধু ট্র্যাকিং — কোনো গ্যারান্টি নয়)</h3>
      <div class="rowline">
        <div class="muted">টার্গেট: <b class="num" id="tg-val">₹5,000</b>/দিন</div>
        <div class="muted">আজ: <b class="num" id="tg-now">₹0</b> (<span id="tg-pc">0</span>%)</div>
      </div>
      <div class="tgt-bar"><div class="tgt-fill" id="tg-fill" style="width:0%"></div></div>
    </div>

    <div class="card sect">
      <h3>কুইক অ্যাকশন</h3>
      <div class="qa">
        <button class="btn p" id="qa-tick">⚡ এজেন্ট চালান</button>
        <button class="btn gr" id="qa-share">📤 স্টোর শেয়ার</button>
        <button class="btn g" id="qa-pause">⏸ থামান</button>
        <button class="btn rd" id="qa-stop">🛑 ইমার্জেন্সি</button>
      </div>
      <div class="muted" style="margin-top:9px">আয়ের পথ: AI কাজ করছে ✓ — প্রথম রিয়েল ₹ আসবে <b>স্টোর শেয়ার করলে</b> (রিয়েল অর্ডার → আপনার UPI) বা <b>প্রপোজাল সাবমিট করলে</b> (ইনকাম ট্যাবে ২টি পথ দেখুন)।</div>
    </div>

    <div class="card sect">
      <h3>লাইভ এক্টিভিটি — AI এজেন্টরা এখন কী করছে</h3>
      <div class="feed" id="feed"><div class="muted">লোড হচ্ছে…</div></div>
    </div>

    <div class="card sect">
      <h3>এই AI কী কী কাজ করে — সব ধরনের কাজ (১০টি)</h3>
      <div class="wt">
        <div class="wi"><div class="ic">🔎</div><div class="nm">কাজ খোঁজা</div><div class="ds">জব বোর্ড ও ফ্রিল্যান্স সাইট ঘেঁটে রিয়েল অর্ডার/লিড</div></div>
        <div class="wi"><div class="ic">📊</div><div class="nm">ডাটা কাজ</div><div class="ds">ওপেন ওয়েব থেকে ডাটা তুলে পরিষ্কার CSV/শিট</div></div>
        <div class="wi"><div class="ic">✍️</div><div class="nm">কনটেন্ট</div><div class="ds">আর্টিকেল, পোস্ট, ক্যাপশন, প্রোপোজাল (AI লেখা)</div></div>
        <div class="wi"><div class="ic">💻</div><div class="nm">কোডিং</div><div class="ds">ছোট স্ক্রিপ্ট, বাগ ফিক্স, ওয়েবসাইটের কাজ</div></div>
        <div class="wi"><div class="ic">⚙️</div><div class="nm">অটোমেশন</div><div class="ds">ওয়ার্কফ্লো/বট প্ল্যান, রিপিট কাজের সেটআপ</div></div>
        <div class="wi"><div class="ic">🧪</div><div class="nm">টেস্টিং</div><div class="ds">সাইট স্ট্যাটাস চেক, QA চেকলিস্ট, বাগ রিপোর্ট</div></div>
        <div class="wi"><div class="ic">✅</div><div class="nm">QC</div><div class="ds">প্রতিটা কাজ স্কোর করে — ৭০+/১০০ হলে পাস</div></div>
        <div class="wi"><div class="ic">📦</div><div class="nm">ডেলিভারি</div><div class="ds">কাজ প্যাক করে রিয়েল UPI ইনভয়েস বানায়</div></div>
        <div class="wi"><div class="ic">💸</div><div class="nm">ফাইন্যান্স</div><div class="ds">ভেরিফায়েড লেজার, ব্যালেন্স, CSV এক্সপোর্ট</div></div>
        <div class="wi"><div class="ic">🧭</div><div class="nm">সুপারভাইজর</div><div class="ds">পুরো পাইপলাইন চালায়, কাজ বরাদ্দ করে</div></div>
      </div>
      <div class="muted" style="margin-top:9px">সততার কথা: এই AI স্ক্রিনে ক্লিক করে না — এটি HTTP fetch-এ সরাসরি ওয়েব পড়ে ও কাজ করে (সার্ভার-সাইড, তাই আরও দ্রুত)। লগইন+ক্যাপচা লাগে এমন সাইট বাদ; খোলা ওয়েবের সব ধরনের কাজ উপরের তালিকায় আছে। টাকা ঢোকে <b>আপনার UPI-তে</b> — আপনি নিশ্চিত করলেই ব্যালেন্সে যোগ হয়।</div>
    </div>
  </section>

  <!-- ============ AGENTS ============ -->
  <section class="panel" id="p-agents" hidden>
    <div class="banner bn-blu">১০টি এজেন্ট স্বয়ংক্রিয়ভাবে কাজ করে: ওপেন ওয়েব থেকে কাজ খোঁজা → বরাদ্দ → AI দিয়ে ডেলিভারেবল → QC → আপনার অনুমোদন → UPI ইনভয়েস। প্রতি ১৫ মিনিটে সাইকেল + যেকোনো সময় ম্যানুয়াল চালানো যায়।</div>
    <div class="ag-grid" id="ag-grid"></div>
  </section>

  <!-- ============ TASKS ============ -->
  <section class="panel" id="p-tasks" hidden>
    <div class="filters sect" id="tk-filters"></div>
    <button class="btn g sm" id="tk-clear" hidden style="margin:0 0 12px">🧹 অপেক্ষমাণ <span id="tk-clear-n">0</span>টি কাজ একসাথে বাতিল করুন (নতুন কাজ আসবে)</button>
    <div id="tk-list"></div>
    <div class="muted" id="tk-count" style="text-align:center;margin-top:6px"></div>
  </section>

  <!-- ============ MONEY ============ -->
  <section class="panel" id="p-money" hidden>
    <div class="card sect">
      <h3>প্রথম রিয়েল ₹ কীভাবে আসবে — ২টি কাজের পথ</h3>
      <div class="banner bn-grn"><b>পথ ১ — স্টোর শেয়ার করুন (সবচেয়ে দ্রুত):</b> নিচের WhatsApp বোতামে চাপুন → বন্ধু/পরিচিত মানুষ/গ্রুপে পাঠান → স্টোর থেকে অর্ডার এলে টাকা <b>সরাসরি আপনার UPI-তে</b> জমা হবে (REAL পেমেন্ট)।</div>
      <div class="banner bn-blu"><b>পথ ২ — প্রপোজাল সাবমিট:</b> AI এজেন্টরা প্রতিটা কাজের জন্য রেডি প্রপোজাল বানায়। নিচের “প্রপোজাল প্যাকেজ” থেকে ক্লায়েন্ট লিংক খুলুন → প্রপোজাল কপি করে পাঠান → ক্লায়েন্ট পেমেন্ট আপনার UPI-তে দিলে “টাকা পেয়েছি” চাপুন।</div>
      <div class="qa">
        <button class="btn gr" id="sh-store">📤 স্টোর শেয়ার (WhatsApp)</button>
        <button class="btn g" id="sh-copy">🔗 স্টোর লিংক কপি</button>
      </div>
      <div class="muted" style="margin-top:9px">সততা: AI কাজ করে ও প্রপোজাল বানায়, কিন্তু <b>টাকা ঢোকে তখনই</b> যখন রিয়েল মানুষ অর্ডার/পেমেন্ট করে। কোনো ভুয়া সংখ্যা এখানে দেখানো হয় না — এজন্যই আজ ₹০, আর শেয়ার করলে প্রথম ₹ আসার পথ খুলে যায়।</div>
    </div>

    <div class="card sect">
      <h3>🏦 ব্যাংকে তুলুন (Withdraw → Bank)</h3>
      <div class="banner bn-grn">টাকা ঢোকে <b>আপনার UPI (<span class="num">9101951141@axl</span>)</b>-তে — এই UPI <b>ব্যাংক-লিংকড</b>, তাই ক্লায়েন্ট পে করা মাত্রই টাকা <b>সরাসরি আপনার ব্যাংক অ্যাকাউন্টে</b> জমা হয়। নিচের Withdraw সেটাকে হিসাব থেকে “ব্যাংকে তোলা” হিসেবে রেকর্ড করে।</div>
      <div class="grid2">
        <div class="fld"><label>পরিমাণ (₹) — উপলব্ধ: <b class="num" id="wd-avail">₹0</b></label><input id="wd-amt" inputmode="numeric" placeholder="500"></div>
        <div class="fld"><label>নোট (ঐচ্ছিক)</label><input id="wd-note" placeholder="যেমন: মাসিক স্যাভিংস"></div>
      </div>
      <button class="btn gr" id="wd-go" style="width:100%">🏦 ব্যাংকে পাঠান (UPI → Bank)</button>
      <div class="muted" style="margin-top:8px">অটো-পেআউট (RazorpayX): <span class="chip red">সংযুক্ত নয়</span> — অটোমেটিক ব্যাংক ট্রান্সফারের জন্য Razorpay <b>LIVE</b> + KYC দরকার; TEST মোডে আসল ব্যাংক পেআউট হয় না, তাই আমরা ভুয়া “পেআউট সফল” দেখাই না। <b>আসল পথ</b>: ক্লায়েন্ট UPI-তে পে করে → টাকা সরাসরি ব্যাংকে → এখানে হিসাব রেকর্ড হয়।</div>
      <div id="wd-list" style="margin-top:10px"><div class="muted">এখনো তোলা হয়নি</div></div>
    </div>

    <div class="card sect">
      <h3>প্রপোজাল প্যাকেজ — রিয়েল ক্লায়েন্টে সাবমিট করুন <span class="chip amb" id="prop-count" style="vertical-align:middle">০</span></h3>
      <div class="muted" style="margin-bottom:9px">এগুলো AI-এর বানানো রেডি প্রপোজাল — <b>এখনো কারো কাছে পাঠানো হয়নি</b>, তাই এগুলো ব্যালেন্সে গোনা হয় না। সাবমিট করলে এবং ক্লায়েন্ট UPI-তে পে করলে তখনই আসল আয়।</div>
      <div id="prop-list"><div class="muted">লোড হচ্ছে…</div></div>
    </div>

    <div class="card sect">
      <h3>নতুন ইনভয়েস (আসল UPI পেমেন্ট)</h3>
      <div class="fld"><label>কী সার্ভিস / কাজ</label><input id="iv-title" placeholder="যেমন: ওয়েবসাইট বাগ ফিক্স"></div>
      <div class="grid2">
        <div class="fld"><label>পরিমাণ (₹)</label><input id="iv-amt" inputmode="numeric" placeholder="499"></div>
        <div class="fld"><label>ক্লায়েন্ট (ঐচ্ছিক)</label><input id="iv-buyer" placeholder="নাম/কোম্পানি"></div>
      </div>
      <button class="btn p" id="iv-create" style="width:100%">＋ ইনভয়েস তৈরি করুন</button>
      <div class="muted" style="margin-top:8px">ইনভয়েস তৈরি হলে <b>রিয়েল UPI লিংক</b> পাবেন — WhatsApp-এ শেয়ার করুন, ক্লায়েন্ট <span class="num">UPI_ID</span>-তে সরাসরি পে করবে। টাকা ঢুকলে “টাকা পেয়েছি” চাপুন — ব্যালেন্স তখনই বাড়বে (ভেরিফায়েড)।</div>
    </div>

    <div class="card sect">
      <h3>ইনভয়েসগুলো</h3>
      <div id="inv-list"><div class="muted">এখনো কোনো ইনভয়েস নেই</div></div>
    </div>

    <div class="card sect">
      <h3>স্টোর অর্ডার (পাবলিক পেজ থেকে)</h3>
      <div class="muted" style="margin-bottom:9px">পাবলিক স্টোর লিংক: <a id="store-link" href="/store" target="_blank" rel="noopener">/store</a> — এই লিংকটি যে কাউকে দিন। অর্ডার এলে এখানে দেখা যাবে।</div>
      <div id="ord-list"><div class="muted">এখনো কোনো অর্ডার নেই</div></div>
    </div>

    <div class="card sect">
      <h3>খরচ যোগ করুন (আসল)</h3>
      <div class="grid2">
        <div class="fld"><label>পরিমাণ (₹)</label><input id="ex-amt" inputmode="numeric" placeholder="100"></div>
        <div class="fld"><label>কী খরচ</label><input id="ex-note" placeholder="যেমন: ডোমেইন"></div>
      </div>
      <button class="btn g" id="ex-add" style="width:100%">খরচ যোগ করুন</button>
    </div>

    <div class="card sect">
      <h3>লেজার — ভেরিফায়েড লেনদেন</h3>
      <div id="tx-list"><div class="muted">এখনো কোনো লেনদেন নেই — আসল টাকা ঢুকলে এখানে দেখা যাবে</div></div>
      <button class="btn g sm" id="csv-btn" style="margin-top:10px">⬇ CSV এক্সপোর্ট</button>
    </div>

    <div class="card sect">
      <h3>Razorpay — TEST স্যান্ডবক্স</h3>
      <div class="banner bn-amb" style="margin-bottom:10px">এটি <b>TEST কী</b> (rzp_test…) — স্যান্ডবক্স পেমেন্ট শুধু ইন্টিগ্রেশন পরীক্ষার জন্য। এগুলো <b>কখনোই</b> ব্যালেন্সে যোগ হয় না। আসল টাকা = UPI ইনভয়েস।</div>
      <button class="btn g" id="rzp-btn">কার্ড/নেটব্যাংকিং TEST পেমেন্ট চালান (₹10)</button>
      <div id="tp-list" style="margin-top:10px"></div>
    </div>
  </section>

  <!-- ============ SETTINGS ============ -->
  <section class="panel" id="p-set" hidden>
    <div class="card sect">
      <h3>প্রমোশন কিট — রিয়েল কাস্টমার আনুন</h3>
      <div class="muted" style="margin-bottom:9px">আয় শুরু হওয়ার সবচেয়ে দ্রুত উপায়: স্টোরের লিংক যত বেশি মানুষের কাছে পৌঁছাবেন, তত বেশি রিয়েল অর্ডার। WhatsApp/Telegram/Facebook-এ শেয়ার করুন।</div>
      <div class="qa">
        <button class="btn gr" id="st-share">📤 WhatsApp শেয়ার</button>
        <button class="btn g" id="st-copy">🔗 লিংক কপি</button>
      </div>
      <div class="muted num" style="margin-top:8px" id="st-store-url"></div>
    </div>

    <div class="card sect">
      <h3>ইঞ্জিন কন্ট্রোল</h3>
      <div class="qa">
        <button class="btn gr" id="st-resume">▶ চালু</button>
        <button class="btn g" id="st-pause">⏸ থামান</button>
        <button class="btn g" id="st-restart">🔄 সব এজেন্ট রিস্টার্ট</button>
        <button class="btn g" id="st-auto">🔁 অটো-ডিসকভার টগল</button>
      </div>
      <div class="muted" style="margin-top:9px" id="st-eng-info"></div>
    </div>

    <div class="card sect">
      <h3>দৈনিক টার্গেট</h3>
      <div class="grid2">
        <div class="fld"><label>টার্গেট (₹/দিন)</label><input id="tg-in" inputmode="numeric"></div>
        <div style="display:flex;align-items:flex-end"><button class="btn p" id="tg-save" style="width:100%">সেভ</button></div>
      </div>
      <div class="muted">টার্গেট শুধু অনুপ্রেরণা — কোনো নিশ্চয়তা নয়। ব্যালেন্স শুধু আসল ভেরিফায়েড পেমেন্ট থেকেই বাড়ে।</div>
    </div>

    <div class="card sect">
      <h3>স্টোরেজ সততা — KV রাইট বাজেট</h3>
      <div class="muted" id="kv-info"></div>
    </div>

    <div class="card sect">
      <h3>AI স্ট্যাটাস</h3>
      <div class="muted" id="ai-info"></div>
    </div>

    <div class="card sect">
      <h3>নিরাপত্তা</h3>
      <div class="fld"><label>পুরনো পিন</label><input id="cp-old" type="password" inputmode="numeric"></div>
      <div class="fld"><label>নতুন পিন</label><input id="cp-new" type="password" inputmode="numeric"></div>
      <button class="btn g" id="cp-btn" style="width:100%">পিন বদলান</button>
      <div class="rowline" style="margin-top:14px">
        <div class="muted">ওয়েবহুক সিক্রেট (HMAC যাচাই):</div>
        <button class="btn g sm" id="wh-btn">দেখান</button>
      </div>
      <div class="muted num" id="wh-val" style="margin-top:6px;word-break:break-all"></div>
    </div>

    <div class="card sect">
      <h3>ডেটা ও মাইগ্রেশন</h3>
      <div class="muted" id="legacy-info">—</div>
    </div>

    <div class="card sect">
      <h3>সততার নীতি</h3>
      <div class="muted">এই ওয়েবসাইটে কোনো ভুয়া সংখ্যা নেই। টোটাল/আজকের ব্যালেন্স = শুধু আপনার নিশ্চিত করা <b>আসল UPI পেমেন্ট</b>। Razorpay TEST = স্যান্ডবক্স, গণনায় আসে না। AI এজেন্টরা সত্যিই ওপেন ওয়েব থেকে কাজ খোঁজে ও ডেলিভারেবল বানায়, তবে এজেন্ট নিজে থেকে কারো হয়ে টাকা তুলতে পারে না — পেমেন্ট আসে আপনার UPI-তে, আপনি যাচাই করে নিশ্চিত করেন।</div>
    </div>

    <div style="text-align:center;margin:16px 0 8px">
      <button class="btn g sm" id="logout">লগ আউট</button>
      <div class="muted" style="margin-top:10px;font-size:11px" id="ver-info">Power Income AI v3.1.1 — সততার নীতি: শুধু ভেরিফায়েড আয়</div>
    </div>
  </section>
</div>

<nav class="tabs" id="tabs" hidden>
  <button class="ti on" data-t="home"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>হোম</button>
  <button class="ti" data-t="agents"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M8 13h.01M16 13h.01M9 17h6"/></svg>এজেন্ট</button>
  <button class="ti" data-t="tasks"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="17" rx="3"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>কাজ</button>
  <button class="ti" data-t="money"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18M7 15h4"/></svg>ইনকাম</button>
  <button class="ti" data-t="set"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14 3h-4l-.5 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2L10 21h4l.5-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z"/></svg>সেটিংস</button>
</nav>

<div id="toast"></div>
<div id="modal-root"></div>

<script>
/* ---------- tiny DOM utils ---------- */
function $(id){return document.getElementById(id)}
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function inr(n){return '₹'+Number(n||0).toLocaleString('en-IN')}
function tm(ts){if(!ts)return '—';var d=new Date(ts);return ('0'+d.getDate()).slice(-2)+'/'+('0'+(d.getMonth()+1)).slice(-2)+' '+('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)}
var TOAST_T=null;
function toast(msg,ms){var t=$('toast');t.textContent=msg;t.className='on';clearTimeout(TOAST_T);TOAST_T=setTimeout(function(){t.className=''},ms||2600)}
function mclose(){ $('modal-root').innerHTML='' }
function storeUrl(){ return location.origin + '/store' }
function shareStore(){
  var u=storeUrl();
  var msg='⚡ আমার AI সার্ভিস স্টোর — AI দিয়ে কনটেন্ট, রিসার্চ, ডাটা-কাজ, কোডিং সব করা হয়। দেখুন: '+u;
  window.open('https://wa.me/?text='+encodeURIComponent(msg),'_blank');
}
function copyStore(){
  var u=storeUrl();
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(u).then(function(){toast('স্টোর লিংক কপি হয়েছে ✓')},function(){toast('কপি হয়নি — লিংক: '+u)})}else{toast('লিংক: '+u)}
}
function modal(html){ $('modal-root').innerHTML='<div class="mback" id="mback"><div class="mcard">'+html+'</div></div>'; $('mback').addEventListener('click',function(e){if(e.target.id==='mback')mclose()}) }

/* ---------- api ---------- */
function lsGet(k){try{return window.localStorage.getItem(k)}catch(e){return null}}
function lsSet(k,v){try{window.localStorage.setItem(k,v)}catch(e){}}
function lsDel(k){try{window.localStorage.removeItem(k)}catch(e){}}
var TOKEN=lsGet('pi_token')||'', ST=null, TAB='home', POLL_T=null, ERRS=0, BUSY=false, TKF='all';
function api(path,opt,cb){
  var o=opt||{};o.headers=Object.assign({'Content-Type':'application/json'},o.headers||{});
  if(TOKEN)o.headers['Authorization']='Bearer '+TOKEN;
  if(o.json)o.body=JSON.stringify(o.json);
  fetch('/api/'+path,o,{cache:'no-store'}).then(function(r){
    return r.json().then(function(j){cb(j,r.status)});
  }).catch(function(e){cb({error:'network: '+e.message},0)});
}
function needLogin(){TOKEN='';lsDel('pi_token');ST=null;$('app').hidden=true;$('tabs').hidden=true;$('login').hidden=false;stopPoll()}

/* ---------- login ---------- */
function doLogin(){
  var ph=$('lg-phone').value.trim(),pin=$('lg-pin').value.trim();
  if(!ph||!pin){$('lg-err').textContent='ফোন ও পিন দিন';return}
  $('lg-btn').disabled=true;$('lg-err').textContent='';
  api('auth/login',{method:'POST',json:{phone:ph,pin:pin}},function(j){
    $('lg-btn').disabled=false;
    if(j.error){$('lg-err').textContent=j.error;return}
    TOKEN=j.token;lsSet('pi_token',TOKEN);
    $('login').hidden=true;$('app').hidden=false;$('tabs').hidden=false;
    boot();
  });
}
$('lg-btn').addEventListener('click',doLogin);
$('lg-pin').addEventListener('keydown',function(e){if(e.key==='Enter')doLogin()});
$('lg-forgot').addEventListener('click',function(){
  modal('<h4>পিন রিসেট (অ্যাডমিন কী)</h4>'+
  '<div class="fld"><label>অ্যাডমিন কী</label><input id="rp-key" type="password" placeholder="admin key"></div>'+
  '<div class="fld"><label>নতুন পিন</label><input id="rp-pin" type="password" inputmode="numeric" placeholder="৪-১০ অক্ষর"></div>'+
  '<div class="lgerr" id="rp-err"></div>'+
  '<button class="btn p" id="rp-go" style="width:100%">রিসেট করুন</button>');
  $('rp-go').addEventListener('click',function(){
    api('auth/reset-pin',{method:'POST',json:{adminKey:$('rp-key').value.trim(),newPin:$('rp-pin').value.trim()}},function(j){
      if(j.error){$('rp-err').textContent=j.error;return}
      mclose();toast('পিন রিসেট হয়েছে — এখন নতুন পিন দিয়ে লগইন করুন');
    });
  });
});

/* ---------- tabs (with back-button support — Android back returns to previous tab, never exits) ---------- */
var TABS=['home','agents','tasks','money','set'];
function setTab(t,noPush){
  TAB=t;
  var ls=document.querySelectorAll('#tabs .ti');
  for(var i=0;i<ls.length;i++)ls[i].className='ti'+(ls[i].getAttribute('data-t')===t?' on':'');
  TABS.forEach(function(x){$('p-'+x).hidden=(x!==t)});
  window.scrollTo(0,0);
  /* instant paint from cached state — tab never shows empty while fetching */
  try{if(ST&&!document.hidden)render()}catch(e){}
  try{
    if(!noPush&&(!history.state||history.state.tab!==t)){history.pushState({tab:t},'','#'+t)}
  }catch(e){}
}
var tabBtns=document.querySelectorAll('#tabs .ti');
for(var i=0;i<tabBtns.length;i++){tabBtns[i].addEventListener('click',function(){setTab(this.getAttribute('data-t'))})}
window.addEventListener('popstate',function(ev){
  if(!TOKEN||!ST)return;
  var t=(ev.state&&ev.state.tab)?ev.state.tab:(location.hash||'').replace('#','');
  if(TABS.indexOf(t)===-1)t='home';
  setTab(t,true);
});

/* ---------- render ---------- */
var PREV={total:null,today:null,pend:null};
function countUp(el,to){
  var from=PREV[el.id]==null?to:PREV[el.id];PREV[el.id]=to;
  if(from===to){el.textContent=inr(to);return}
  var t0=null,dur=500;
  function step(ts){if(!t0)t0=ts;var p=Math.min(1,(ts-t0)/dur);var v=from+(to-from)*(1-Math.pow(1-p,3));el.textContent=inr(Math.round(v));if(p<1)requestAnimationFrame(step)}
  requestAnimationFrame(step);
}
function render(){
  if(!ST)return;
  var B=ST.balances||{};
  countUp($('b-total'),B.total||0);
  countUp($('b-today'),B.today||0);
  countUp($('b-pend'),B.pending||0);
  $('bn-upi').textContent=ST.upiId||'UPI';
  $('bn-stop').hidden=!(ST.engine&&ST.engine.stopped);
  var kv=ST.kvBudget||{};
  if(kv.lastError||kv.skipped>0){
    $('bn-kv').hidden=false;
    $('bn-kv').innerHTML='⚠️ আজ এই মুহূর্তে KV সেভ: <b>'+kv.writes+'/'+kv.budget+'</b>'+(kv.lastError?(' — শেষ ত্রুটি: '+esc(kv.lastError)):'')+'. এজেন্টরা মেমোরিতে কাজ চালিয়ে যাচ্ছে; সেভ রিসেট হবে '+esc(kv.resetsUtc||'')+'। (আগের "KV put() limit exceeded" সমস্যাটি এই নতুন ডিজাইনে আর হবে না — এখন দিনে সর্বোচ্চ '+kv.budget+'টি সেভ, আগে ছিল হাজার হাজার)';
  } else $('bn-kv').hidden=true;

  var en=ST.engine||{};
  $('s-engine').innerHTML=en.stopped?'<span style="color:var(--red)">থেমে আছে</span>':'<span style="color:var(--grn)">চলছে ✓</span>';
  var act=0;(ST.agents||[]).forEach(function(a){if(a.enabled)act++});
  $('s-agents').textContent=act+'/১০';
  var pip=(ST.tasks||[]).filter(function(t){return ['discovered','assigned','in_progress','qc_review','revision','awaiting_approval','delivered_ready','payment_pending'].indexOf(t.status)!==-1}).length;
  $('s-tasks').textContent=pip;
  $('s-ai').textContent=ST.ai&&ST.ai.ok?(ST.ai.model||'').replace('@cf/meta/',''):'heuristic';
  $('s-lasttick').textContent=en.lastTick?('শেষ সাইকেল: '+tm(en.lastTick)+' (মোট '+ (en.tickCount||0) +' সাইকেল)')+' — প্রতি ১৫ মিনিটে অটো + ম্যানুয়াল':'প্রথম সাইকেল শুরু হচ্ছে…';
  $('hd-sub').textContent='সাইকেল '+(en.tickCount||0)+' • সেভ '+(en.savedAt?tm(en.savedAt):'—');
  $('hd-live').innerHTML=ERRS>2?'<span class="dot red"></span>অফলাইন':'<span class="dot"></span>LIVE';
  $('off-banner').hidden=ERRS<=2;

  /* target */
  $('tg-val').textContent=inr(ST.target&&ST.target.daily||5000);
  var todayNet=B.today||0, td=Math.max(1,ST.target&&ST.target.daily||5000);
  var pc=Math.max(0,Math.min(100,Math.round(todayNet/td*100)));
  $('tg-now').textContent=inr(todayNet);$('tg-pc').textContent=pc;$('tg-fill').style.width=pc+'%';

  /* chart */
  drawChart(B.days||[]);

  /* feed */
  var FTYPE={engine:'⚙️',agent:'🤖',qc:'✅',discovery:'🔎',finance:'💸',delivery:'📦',store:'🛍️',payment:'💳',system:'✨',task:'📋'};
  var fd=$('feed');
  if(!(ST.events||[]).length){fd.innerHTML='<div class="muted">এখনো কোনো এক্টিভিটি নেই — “এজেন্ট চালান” চাপুন</div>'}
  else{
    var h='';
    ST.events.slice(0,20).forEach(function(e){
      h+='<div class="fitem"><div class="fico">'+(FTYPE[e.type]||'•')+'</div><div style="min-width:0"><div class="fm">'+esc(e.msg)+'</div><div class="ft">'+tm(e.at)+'</div></div></div>';
    });
    fd.innerHTML=h;
  }

  if(TAB==='agents')renderAgents();
  if(TAB==='tasks')renderTasks();
  if(TAB==='money')renderMoney();
  if(TAB==='set')renderSet();
}

function drawChart(days){
  var svg=$('chart');if(!svg)return;
  var W=700,H=130,pad=6,bw=Math.max(4,Math.floor((W-pad*2)/Math.max(1,days.length))-3);
  var max=1;days.forEach(function(d){if(Math.abs(d.amount)>max)max=Math.abs(d.amount)});
  var h='';
  days.forEach(function(d,i){
    var v=Math.abs(d.amount),bh=Math.max(2,Math.round(v/max*(H-30)));
    var x=pad+i*(bw+3),y=H-16-bh;
    var col=d.amount>0?'#34d399':(d.amount<0?'#fb7185':'rgba(255,255,255,.13)');
    h+='<rect x="'+x+'" y="'+y+'" width="'+bw+'" height="'+bh+'" rx="3" fill="'+col+'"/>';
    if(i%2===0)h+='<text x="'+(x+bw/2)+'" y="'+(H-4)+'" font-size="9" fill="#7b88ad" text-anchor="middle">'+d.day.slice(8,10)+'</text>';
  });
  svg.innerHTML=h;
  $('chart-max').textContent='সর্বোচ্চ দিন: '+inr(max);
}

function statusChip(s){
  var map={discovered:['blu','খোঁজা হয়েছে'],assigned:['vio','বরাদ্দ'],in_progress:['vio','চলমান'],qc_review:['amb','QC পরীক্ষা'],awaiting_approval:['amb','আপনার অনুমোদন বাকি'],revision:['amb','সংশোধন'],delivered:['blu','ডেলিভারি'],delivered_ready:['grn','অনুমোদিত'],payment_pending:['amb','প্রপোজাল রেডি — সাবমিট করুন'],paid:['grn','পরিশোধিত'],failed:['red','ব্যর্থ'],rejected:['red','বাতিল']};
  var m=map[s]||['mut',s];
  return '<span class="chip '+m[0]+'">'+m[1]+'</span>';
}

function renderAgents(){
  var g=$('ag-grid');var h='';
  (ST.agents||[]).forEach(function(a){
    var s=a.stats||{};
    h+='<div class="ag"><div class="hd"><div class="agic">🤖</div><div style="min-width:0;flex:1"><div class="nm">'+esc(a.bn)+'</div><div class="rl">'+esc(a.role)+'</div></div></div>'+
    '<div class="strow">'+
    '<span class="chip '+(a.enabled?'grn':'mut')+'">'+(a.enabled?'চালু':'বন্ধ')+'</span>'+
    (a.status==='working'?'<span class="chip vio">কাজ করছে</span>':'<span class="chip mut">idle</span>')+
    '<span class="chip mut">কাজ: '+ (s.tasksCompleted||0) +'</span>'+
    '<span class="chip mut">AI কল: '+ (s.aiCalls||0) +'</span>'+
    '<span class="chip mut">শেষ: '+tm(s.lastRunAt)+'</span>'+
    '</div>'+
    ((a.log&&a.log.length)?'<div class="aglog">'+a.log.map(function(l){return esc(l)}).join('<br>')+'</div>':'')+
    '<div class="actrow"><button class="btn g sm" data-agon="'+a.id+'">'+(a.enabled?'⏸ থামান':'▶ চালু')+'</button></div>'+
    '</div>';
  });
  g.innerHTML=h||'<div class="muted">লোড হচ্ছে…</div>';
  var bs=g.querySelectorAll('[data-agon]');
  for(var i=0;i<bs.length;i++){bs[i].addEventListener('click',function(){
    var id=this.getAttribute('data-agon');
    var cur=ST.agents.find(function(a){return a.id===id});
    api('agents/toggle',{method:'POST',json:{id:id,enabled:!(cur&&cur.enabled)}},function(j){if(j.error)toast(j.error);else{toast(cur.bn+(j.enabled?' চালু':' বন্ধ'));refresh()}});
  })}
}

function renderTasks(){
  var fl=$('tk-filters');
  if(!fl.getAttribute('data-init')){
    var opts=[['all','সব'],['awaiting_approval','অনুমোদন বাকি'],['in_progress','চলমান'],['qc_review','QC'],['payment_pending','পেমেন্ট বাকি'],['paid','পরিশোধিত'],['discovered','নতুন'],['rejected','বাতিল']];
    var h='';opts.forEach(function(o){h+='<button class="fch'+(o[0]==='all'?' on':'')+'" data-f="'+o[0]+'">'+o[1]+'</button>'});
    fl.innerHTML=h;fl.setAttribute('data-init','1');
    var fs=fl.querySelectorAll('.fch');
    for(var i=0;i<fs.length;i++){fs[i].addEventListener('click',function(){
      TKF=this.getAttribute('data-f');
      var all=fl.querySelectorAll('.fch');for(var k=0;k<all.length;k++)all[k].className='fch'+(all[k]===this?' on':'');
      renderTasks();
    })}
  }
  var list=$('tk-list');var ts=(ST.tasks||[]).filter(function(t){return TKF==='all'||t.status===TKF});
  var nwait=(ST.tasks||[]).filter(function(t){return t.status==='awaiting_approval'}).length;
  var clr=$('tk-clear');
  if(nwait>0){clr.hidden=false;$('tk-clear-n').textContent=nwait}else{clr.hidden=true}
  if(!ts.length){list.innerHTML='<div class="muted" style="text-align:center;padding:20px">এই ফিল্টারে কোনো কাজ নেই</div>';$('tk-count').textContent='';return}
  var h='';
  ts.slice(0,50).forEach(function(t){
    h+='<div class="tk"><div class="rowline"><div class="ttl">'+esc(t.title)+'</div>'+statusChip(t.status)+'</div>'+
    '<div class="src">সোর্স: '+esc(t.source||'—')+(t.company?(' • '+esc(t.company)):'')+' • এজেন্ট: '+esc((t.assignedAgent||t.agentType||'—'))+' • '+tm(t.createdAt)+'</div>'+
    '<div class="met">'+(t.qcScore!=null?'<span class="chip '+(t.qcScore>=70?'grn':'red')+'">QC '+t.qcScore+'/100</span>':'')+
    (t.engineMode?'<span class="chip mut">'+(t.engineMode==='ai'?'AI ডেলিভারেবল':'heuristic')+'</span>':'')+
    (t.price?'<span class="chip vio">'+inr(t.price)+'</span>':'')+
    (t.sourceUrl?'<a class="chip blu" href="'+esc(t.sourceUrl)+'" target="_blank" rel="noopener">সোর্স লিংক ↗</a>':'')+
    '</div>'+
    (t.status==='awaiting_approval'?'<div class="actrow"><button class="btn gr sm" data-ap="'+t.id+'">✓ অনুমোদন (ইনভয়েস তৈরি হবে)</button><button class="btn rd sm" data-rj="'+t.id+'">✕ বাতিল</button></div>':'')+
    (t.deliverable?'<button class="btn g sm" data-dl="'+t.id+'" style="margin-top:10px">📄 ডেলিভারেবল দেখুন</button>':'')+
    '</div>';
  });
  list.innerHTML=h;
  $('tk-count').textContent='মোট '+ts.length+'টি কাজ (সর্বশেষ ৫০টি দেখানো হচ্ছে)';
  var aps=list.querySelectorAll('[data-ap]');
  for(var i=0;i<aps.length;i++){aps[i].addEventListener('click',function(){
    var id=this.getAttribute('data-ap');this.disabled=true;
    api('tasks/approve',{method:'POST',json:{id:id}},function(j){
      if(j.error){toast(j.error);refresh();return}
      var inv=j.invoice||{};
      modal('<h4>অনুমোদিত ✓ — ইনভয়েস '+esc(inv.no||'')+'</h4><p class="muted">পরিমাণ: <b class="num">'+inr(inv.amount||0)+'</b> (পেন্ডিং ব্যালেন্সে যোগ হয়েছে)</p><p class="muted" style="margin:8px 0">রিয়েল UPI লিংক শেয়ার করে টাকা আনুন:</p><div class="actrow"><a class="btn p" href="'+esc(inv.upiLink||'#')+'">UPI অ্যাপে পে করুন</a><button class="btn g" id="m-share">WhatsApp শেয়ার</button></div><button class="btn g sm" id="m-x" style="margin-top:10px;width:100%">বন্ধ</button>');
      $('m-x').addEventListener('click',mclose);
      $('m-share').addEventListener('click',function(){
        var txt='Invoice '+inv.no+' — '+inr(inv.amount)+' — pay via UPI: '+ST.upiId+' (link: '+inv.upiLink+')';
        window.open('https://wa.me/?text='+encodeURIComponent(txt),'_blank');
      });
      refresh();
    });
  })}
  var rjs=list.querySelectorAll('[data-rj]');
  for(var j=0;j<rjs.length;j++){rjs[j].addEventListener('click',function(){
    var id=this.getAttribute('data-rj');
    api('tasks/reject',{method:'POST',json:{id:id}},function(j2){toast(j2.error||'বাতিল করা হয়েছে');refresh()});
  })}
  var dls=list.querySelectorAll('[data-dl]');
  for(var k=0;k<dls.length;k++){dls[k].addEventListener('click',function(){
    var id=this.getAttribute('data-dl');
    var t=(ST.tasks||[]).find(function(x){return x.id===id});
    if(t)modal('<h4>ডেলিভারেবল</h4><div style="font-size:12.5px;line-height:1.7;white-space:pre-wrap;max-height:50dvh;overflow-y:auto">'+esc(t.deliverable)+'</div><button class="btn g sm" id="m-x2" style="margin-top:12px;width:100%">বন্ধ</button>'),$('m-x2').addEventListener('click',mclose);
  })}
}

function renderMoney(){
  /* withdraw → bank (real ledger path: UPI is bank-linked) */
  var wb=$('wd-avail');if(wb)wb.textContent=inr((ST.balances||{}).total||0);
  var wl=$('wd-list');
  var wds=(ST.withdrawals||[]);
  if(!wds.length){wl.innerHTML='<div class="muted">এখনো তোলা হয়নি — ব্যালেন্স হলে উপরের বোতাম থেকে ব্যাংকে পাঠান</div>'}
  else{
    var wh='';
    wds.forEach(function(v){
      wh+='<div class="inv"><div class="hd"><div style="min-width:0"><div style="font-weight:700;font-size:13px">🏦 ব্যাংকে তোলা (UPI → Bank)</div><div class="muted" style="margin-top:3px">'+esc(v.upi||'')+' • '+tm(v.createdAt)+(v.note?(' • '+esc(v.note)):'')+'</div></div><div style="text-align:right"><div class="amt num">-'+inr(v.amount)+'</div><div style="margin-top:4px"><span class="chip grn">রেকর্ডেড ✓</span></div></div></div></div>';
    });
    wl.innerHTML=wh;
  }
  /* proposal packages (auto invoices from discovered jobs) — honest section */
  var pl=$('prop-list');
  var props=(ST.invoices||[]).filter(function(x){return x.kind==='auto'&&x.status==='sent'});
  var pc=$('prop-count');if(pc)pc.textContent=props.length+'টি';
  if(!props.length){pl.innerHTML='<div class="muted">এখনো কোনো প্রপোজাল নেই — এজেন্টরা কাজ করলে এখানে জমা হবে</div>'}
  else{
    var ph='';
    props.slice(0,12).forEach(function(v){
      var tk=(ST.tasks||[]).find(function(x){return x.id===v.taskId})||{};
      ph+='<div class="inv"><div class="hd"><div style="min-width:0"><div style="font-weight:700;font-size:13px">'+esc(v.title)+'</div><div class="muted" style="margin-top:3px">'+esc(v.no)+' • '+inr(v.amount)+' • প্রপোজাল রেডি</div></div></div>';
      ph+='<div class="actrow">'+(tk.sourceUrl?'<a class="btn p sm" href="'+esc(tk.sourceUrl)+'" target="_blank" rel="noopener">🌐 ক্লায়েন্ট লিংক</a>':'')+(tk.deliverable?'<button class="btn g sm" data-pcp="'+esc(v.id)+'">📋 প্রপোজাল কপি</button>':'')+'<button class="btn gr sm" data-pws="'+esc(v.id)+'">📤 প্রস্তাব পাঠান</button></div>';
      ph+='</div>';
    });
    pl.innerHTML=ph;
    var pcs=pl.querySelectorAll('[data-pcp]');
    for(var pi=0;pi<pcs.length;pi++){pcs[pi].addEventListener('click',function(){
      var vid=this.getAttribute('data-pcp');var vv=props.find(function(x){return x.id===vid});var tk=(ST.tasks||[]).find(function(x){return x.id===vv.taskId})||{};
      var txt='প্রস্তাব — '+vv.title+'\\n\\n'+(tk.deliverable||'')+'\\n\\nপেমেন্ট (UPI): '+ST.upiId;
      if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(function(){toast('প্রপোজাল কপি হয়েছে ✓ — ক্লায়েন্ট লিংকে গিয়ে পাঠান')},function(){toast('কপি হয়নি')})}else{toast('প্রপোজাল দেখুন টাস্ক পেজে')}
    })}
    var pws=pl.querySelectorAll('[data-pws]');
    for(var pw=0;pw<pws.length;pw++){pws[pw].addEventListener('click',function(){
      var vid=this.getAttribute('data-pws');var vv=props.find(function(x){return x.id===vid});var tk=(ST.tasks||[]).find(function(x){return x.id===vv.taskId})||{};
      var txt='প্রস্তাব: '+vv.title+' — '+inr(vv.amount)+(tk.sourceUrl?(' — বিস্তারিত: '+tk.sourceUrl):'')+' — পেমেন্ট UPI: '+ST.upiId;
      window.open('https://wa.me/?text='+encodeURIComponent(txt),'_blank');
    })}
  }

  var inv=$('inv-list');
  var list=(ST.invoices||[]);
  if(!list.length){inv.innerHTML='<div class="muted">এখনো কোনো ইনভয়েস নেই — উপরে তৈরি করুন বা কাজ অনুমোদন করুন</div>'}
  else{
    var h='';
    list.forEach(function(v){
      var chip=v.status==='paid'?'<span class="chip grn">পরিশোধিত ✓</span>':(v.status==='canceled'?'<span class="chip mut">বাতিল</span>':(v.kind==='auto'?'<span class="chip blu">প্রপোজাল</span>':'<span class="chip amb">পেন্ডিং</span>'));
      h+='<div class="inv"><div class="hd"><div style="min-width:0"><div style="font-weight:700;font-size:13.5px">'+esc(v.no)+' — '+esc(v.title)+'</div><div class="muted" style="margin-top:3px">'+(v.buyer?('ক্লায়েন্ট: '+esc(v.buyer)+' • '):'')+tm(v.createdAt)+(v.paidRef?(' • রেফ: '+esc(v.paidRef)):'')+'</div></div><div style="text-align:right"><div class="amt num">'+inr(v.amount)+'</div><div style="margin-top:4px">'+chip+'</div></div></div>';
      if(v.status==='sent'){
        h+='<div class="actrow"><a class="btn p sm" href="'+esc(v.upiLink)+'">UPI-তে পে করুন</a><button class="btn g sm" data-ws="'+v.id+'">WhatsApp শেয়ার</button><button class="btn gr sm" data-pd="'+v.id+'">✓ টাকা পেয়েছি</button><button class="btn g sm" data-cx="'+v.id+'">বাতিল</button></div>';
      }
      h+='</div>';
    });
    inv.innerHTML=h;
    var ws=inv.querySelectorAll('[data-ws]');
    for(var i=0;i<ws.length;i++){ws[i].addEventListener('click',function(){
      var vid=this.getAttribute('data-ws');var vv=(ST.invoices||[]).find(function(x){return x.id===vid});
      if(!vv)return;
      window.open('https://wa.me/?text='+encodeURIComponent('Invoice '+vv.no+' — '+vv.title+' — '+inr(vv.amount)+' — Pay via UPI: '+ST.upiId+' — Link: '+vv.upiLink),'_blank');
    })}
    var pds=inv.querySelectorAll('[data-pd]');
    for(var k=0;k<pds.length;k++){pds[k].addEventListener('click',function(){
      var vid=this.getAttribute('data-pd');
      modal('<h4>টাকা পেয়েছেন? ভেরিফাই করুন</h4><p class="muted">আপনার UPI অ্যাপে টাকা ঢুকেছে দেখে তারপর নিশ্চিত করুন। এখানে নিশ্চিত করলেই ব্যালেন্স বাড়বে (ভেরিফায়েড)।</p><div class="fld"><label>পেমেন্ট রেফারেন্স (UTR/ট্রানজেকশন আইডি, ঐচ্ছিক)</label><input id="pd-ref" placeholder="যেমন: 402512345678"></div><button class="btn gr" id="pd-go" style="width:100%;margin-top:6px">✓ ভেরিফায়েড করুন — ব্যালেন্সে যোগ</button>');
      $('pd-go').addEventListener('click',function(){
        api('invoice/mark-paid',{method:'POST',json:{id:vid,ref:$('pd-ref').value.trim()}},function(j){
          if(j.error){toast(j.error);return}
          mclose();toast('ভেরিফায়েড ✓ '+inr((j.invoice||{}).amount||0)+' ব্যালেন্সে যোগ হয়েছে');refresh();
        });
      });
    })}
    var cxs=inv.querySelectorAll('[data-cx]');
    for(var m=0;m<cxs.length;m++){cxs[m].addEventListener('click',function(){
      var vid=this.getAttribute('data-cx');
      api('invoice/cancel',{method:'POST',json:{id:vid}},function(j){toast(j.error||'বাতিল');refresh()});
    })}
  }

  /* store orders */
  var od=$('ord-list');
  var ords=(ST.orders||[]);
  if(!ords.length){od.innerHTML='<div class="muted">এখনো কোনো অর্ডার নেই</div>'}
  else{
    var h2='';
    ords.forEach(function(o){
      h2+='<div class="inv"><div class="hd"><div style="min-width:0"><div style="font-weight:700;font-size:13px">'+esc(o.itemTitle)+'</div><div class="muted" style="margin-top:3px">'+esc(o.name)+(o.phone?(' • '+esc(o.phone)):'')+' • '+tm(o.createdAt)+(o.ref?(' • রেফ: '+esc(o.ref)):'')+'</div></div><div style="text-align:right"><div class="amt num">'+inr(o.amount)+'</div><div style="margin-top:4px">'+(o.status==='paid'?'<span class="chip grn">পরিশোধিত ✓</span>':'<span class="chip amb">পেন্ডিং</span>')+'</div></div></div>'+(o.status!=='paid'?'<div class="actrow"><button class="btn gr sm" data-ov="'+o.id+'">✓ টাকা পেয়েছি (ভেরিফাই)</button></div>':'')+'</div>';
    });
    od.innerHTML=h2;
    var ovs=od.querySelectorAll('[data-ov]');
    for(var q=0;q<ovs.length;q++){ovs[q].addEventListener('click',function(){
      var oid=this.getAttribute('data-ov');
      api('order/verify',{method:'POST',json:{id:oid,ref:''}},function(j){toast(j.error||'ভেরিফায়েড ✓');refresh()});
    })}
  }

  /* ledger */
  var tx=$('tx-list');
  var txs=(ST.txns||[]);
  if(!txs.length){tx.innerHTML='<div class="muted">এখনো কোনো লেনদেন নেই — আসল টাকা ঢুকলে এখানে দেখা যাবে</div>'}
  else{
    var h3='';
    txs.slice(0,30).forEach(function(t){
      var cls=t.type==='income'?'in':'ex';
      h3+='<div class="tx"><div style="min-width:0"><div class="n">'+esc(t.note||t.source)+'</div><div class="s">'+tm(t.createdAt)+' • '+esc(t.source)+(t.ref?(' • '+esc(t.ref)):'')+'</div></div><div class="a num '+cls+'">'+(t.type==='income'?'+':'−')+inr(t.amount)+'</div></div>';
    });
    tx.innerHTML=h3;
  }

  /* test pays */
  var tp=$('tp-list');
  var tps=(ST.testPays||[]);
  tp.innerHTML=tps.length?'<div class="muted" style="margin-bottom:6px">যাচাই হওয়া TEST পেমেন্ট (স্যান্ডবক্স — ব্যালেন্সে যোগ হয়নি):</div>'+tps.slice(0,5).map(function(p){return '<div class="muted num" style="font-size:11px">'+esc(p.paymentId)+' • '+tm(p.at)+'</div>'}).join(''):'<div class="muted">এখনো কোনো TEST পেমেন্ট হয়নি</div>';
}

function renderSet(){
  var en=ST.engine||{};
  $('st-eng-info').textContent='ইঞ্জিন: '+(en.stopped?'থেমে আছে':'চলছে')+' • অটো-ডিসকভার: '+(en.autoDiscover?'চালু':'বন্ধ')+' • সাইকেল: '+(en.tickCount||0)+' • শেষ: '+tm(en.lastTick);
  var su=$('st-store-url');if(su)su.textContent='স্টোর লিংক: '+storeUrl();
  $('tg-in').value=ST.target&&ST.target.daily||5000;
  var kv=ST.kvBudget||{};
  $('kv-info').innerHTML='আজকের সেভ: <b>'+kv.writes+'/'+kv.budget+'</b> (লিমিটের নিচে থাকতে স্বয়ংক্রিয়ভাবে থামে)'+(kv.skipped?(' • বাকিফেরত: '+kv.skipped):'')+' • শেষ সেভ: '+tm(kv.lastSaveAt||0)+(kv.lastError?('<br>শেষ ত্রুটি: '+esc(kv.lastError)):'')+'<br>রিসেট: '+esc(kv.resetsUtc||'')+'. পুরনো ভার্সনে প্রতি রিকোয়েস্টে KV লেখা হতো → দিন শেষ হওয়ার আগেই লিমিট ছাড়িয়ে যেত। এখন সব একটাই স্টেট ব্লবে, দিনে ≤'+kv.budget+' সেভ।';
  var ai=ST.ai||{};
  $('ai-info').innerHTML=ai.ok?('চালু ✓ মডেল: <b>'+esc(ai.model||'')+'</b> • AI কল: '+(ai.calls||0)):(ai.error?('AI এখন অপলব্ধ — <b>heuristic মোডে</b> কাজ চলছে (কোনো ভুয়া দেখানো হচ্ছে না)। ত্রুটি: '+esc(ai.error)):'AI প্রোব হচ্ছে…');
  $('legacy-info').textContent=ST.legacyNote||'দুটি অ্যাপ এখন একটাই ওয়েবসাইট। পুরনো power-income ডেটা তার নিজস্ব নেমস্পেসে অক্ষত আছে — কিছুই মোছা হয়নি।';
  $('ver-info').textContent='Power Income AI v'+ST.ver+' • rev '+ST.rev;
}

/* ---------- actions ---------- */
$('qa-tick').addEventListener('click',function(){this.disabled=true;toast('সাইকেল চলছে — এজেন্টরা কাজ করছে…');api('engine/tick',{method:'POST',json:{}},function(j){$('qa-tick').disabled=false;if(j.error){toast(j.error);return}var o=j.out||{};toast('সাইকেল শেষ: '+ (o.discovered||0)+' খোঁজা • '+(o.assigned||0)+' বরাদ্দ • '+(o.executed||0)+' ডেলিভারেবল • '+(o.qcd||0)+' QC');refresh()})});
function engCtrl(action,okMsg){api('engine/control',{method:'POST',json:{action:action}},function(j){toast(j.error||okMsg);refresh()})}
$('qa-pause').addEventListener('click',function(){engCtrl('pause','ইঞ্জিন থামানো হয়েছে')});
$('qa-stop').addEventListener('click',function(){
  modal('<h4>🛑 ইমার্জেন্সি স্টপ</h4><p class="muted">সব এজেন্ট সাথে সাথে থেমে যাবে। চালু করতে সেটিংস → রিস্টার্ট।</p><div class="actrow"><button class="btn rd" id="ms-yes">হ্যাঁ, থামান</button><button class="btn g" id="ms-no">না</button></div>');
  $('ms-yes').addEventListener('click',function(){mclose();engCtrl('emergency','🛑 সব থামানো হয়েছে')});
  $('ms-no').addEventListener('click',mclose);
});
$('qa-share').addEventListener('click',function(){shareStore()});
var SH1=$('sh-store');if(SH1)SH1.addEventListener('click',function(){shareStore()});
var SH2=$('sh-copy');if(SH2)SH2.addEventListener('click',function(){copyStore()});
var SS1=$('st-share');if(SS1)SS1.addEventListener('click',function(){shareStore()});
var SS2=$('st-copy');if(SS2)SS2.addEventListener('click',function(){copyStore()});
$('tk-clear').addEventListener('click',function(){
  modal('<h4>সব অপেক্ষমাণ কাজ বাতিল?</h4><p class="muted">মালিকের অনুমোদনের অপেক্ষায় থাকা সব কাজ বাতিল হবে — পাইপলাইন খালি হলে এজেন্টরা সাথে সাথে নতুন কাজ আনা শুরু করবে।</p><div class="actrow"><button class="btn rd" id="tc-yes">হ্যাঁ, সব বাতিল</button><button class="btn g" id="tc-no">না</button></div>');
  $('tc-yes').addEventListener('click',function(){
    api('tasks/reject-all-pending',{method:'POST',json:{}},function(j){mclose();toast(j.error||(j.count+'টি কাজ বাতিল — নতুন কাজ আসবে'));refresh()});
  });
  $('tc-no').addEventListener('click',mclose);
});
$('iv-create').addEventListener('click',function(){
  var t=$('iv-title').value.trim(),a=Math.round(Number($('iv-amt').value)||0);
  if(!t||!a){toast('সার্ভিসের নাম ও পরিমাণ দিন');return}
  api('invoice/create',{method:'POST',json:{title:t,amount:a,buyer:$('iv-buyer').value.trim()}},function(j){
    if(j.error){toast(j.error);return}
    $('iv-title').value='';$('iv-amt').value='';$('iv-buyer').value='';
    toast('ইনভয়েস '+j.invoice.no+' তৈরি — UPI লিংক শেয়ার করুন');refresh();
  });
});
$('ex-add').addEventListener('click',function(){
  var a=Math.round(Number($('ex-amt').value)||0);
  if(!a){toast('পরিমাণ দিন');return}
  api('txn/expense',{method:'POST',json:{amount:a,note:$('ex-note').value.trim()||'খরচ'}},function(j){
    if(j.error){toast(j.error);return}
    $('ex-amt').value='';$('ex-note').value='';toast('খরচ যোগ হয়েছে');refresh();
  });
});
$('wd-go').addEventListener('click',function(){
  var a=Math.round(Number($('wd-amt').value)||0);
  if(!a){toast('পরিমাণ (₹) দিন');return}
  $('wd-go').disabled=true;
  api('withdraw',{method:'POST',json:{amount:a,note:$('wd-note').value.trim()}},function(j){
    $('wd-go').disabled=false;
    if(j.error){toast(j.error);return}
    $('wd-amt').value='';$('wd-note').value='';
    toast('🏦 '+inr(a)+' ব্যাংকে তোলা রেকর্ড হয়েছে — UPI টাকা সরাসরি আপনার ব্যাংকে যায়');refresh();
  });
});
$('csv-btn').addEventListener('click',function(){
  fetch('/api/export/txns.csv',{headers:{'Authorization':'Bearer '+TOKEN}}).then(function(r){return r.blob()}).then(function(bl){
    var u=URL.createObjectURL(bl);var a=document.createElement('a');a.href=u;a.download='power-income-txns.csv';document.body.appendChild(a);a.click();a.remove();
    setTimeout(function(){URL.revokeObjectURL(u)},2000);toast('CSV ডাউনলোড শুরু');
  }).catch(function(){toast('ডাউনলোড ব্যর্থ')});
});
$('rzp-btn').addEventListener('click',function(){
  toast('TEST অর্ডার তৈরি হচ্ছে…');
  api('payments/order',{method:'POST',json:{amount:10,note:'test checkout'}},function(j){
    if(j.error){toast(j.error);return}
    if(!window.Razorpay){
      var s=document.createElement('script');s.src='https://checkout.razorpay.com/v1/checkout.js';
      s.onload=function(){openRzp(j)};s.onerror=function(){toast('Razorpay স্ক্রিপ্ট লোড ব্যর্থ');};
      document.head.appendChild(s);
    } else openRzp(j);
  });
});
function openRzp(j){
  try{
    var rz=new window.Razorpay({key:j.keyId,amount:(j.amount||10)*100,currency:'INR',name:'Power Income AI (TEST)',description:'Sandbox — not real money',order_id:j.orderId,theme:{color:'#7c5cff'},
      handler:function(res){
        api('payments/verify',{method:'POST',json:{orderId:res.razorpay_order_id,paymentId:res.razorpay_payment_id,signature:res.razorpay_signature}},function(v){
          toast(v.error||('TEST পেমেন্ট যাচাই ✓ (স্যান্ডবক্স — ব্যালেন্সে যোগ হয়নি)'));refresh();
        });
      }});
    rz.open();
  }catch(e){toast('Razorpay: '+e.message)}
}
$('st-resume').addEventListener('click',function(){engCtrl('resume','চালু হয়েছে')});
$('st-pause').addEventListener('click',function(){engCtrl('pause','থামানো হয়েছে')});
$('st-restart').addEventListener('click',function(){engCtrl('restart','সব এজেন্ট চালু')});
$('st-auto').addEventListener('click',function(){
  var cur=ST.engine&&ST.engine.autoDiscover;
  api('engine/control',{method:'POST',json:{action:'autodiscover',value:!cur}},function(j){toast(j.error||('অটো-ডিসকভার '+(!cur?'চালু':'বন্ধ')));refresh()});
});
$('tg-save').addEventListener('click',function(){
  api('settings',{method:'POST',json:{target:{daily:Math.max(1,Math.round(Number($('tg-in').value)||5000))}}},function(j){toast(j.error||'টার্গেট সেভ হয়েছে');refresh()});
});
$('cp-btn').addEventListener('click',function(){
  api('auth/change-pin',{method:'POST',json:{oldPin:$('cp-old').value.trim(),newPin:$('cp-new').value.trim()}},function(j){
    if(j.error){toast(j.error);return}
    toast('পিন বদলেছে — আবার লগইন করুন');needLogin();
  });
});
$('wh-btn').addEventListener('click',function(){
  modal('<h4>ওয়েবহুক সিক্রেট</h4><div class="fld"><label>পিন দিন</label><input id="wh-pin" type="password" inputmode="numeric"></div><button class="btn p" id="wh-go" style="width:100%">দেখান</button>');
  $('wh-go').addEventListener('click',function(){
    api('security/reveal-webhook',{method:'POST',json:{pin:$('wh-pin').value.trim()}},function(j){
      if(j.error){toast(j.error);return}
      mclose();modal('<h4>ওয়েবহুক সিক্রেট</h4><p class="muted num" style="word-break:break-all">'+esc(j.secret)+'</p><p class="muted" style="margin-top:8px">POST /api/webhook/inbound — হেডার X-Signature = HMAC-SHA256(secret, raw JSON)</p><button class="btn g sm" id="wh-c" style="width:100%;margin-top:8px">বন্ধ</button>');
      $('wh-c').addEventListener('click',mclose);
    });
  });
});
$('logout').addEventListener('click',needLogin);

/* ---------- poll ---------- */
function refresh(){
  if(!TOKEN)return;
  api('state',{},function(j,s){
    if(s===401){needLogin();return}
    if(j.error||!j.ok){ERRS++;return}
    ERRS=0;ST=j;render();
  });
}
function startPoll(){stopPoll();POLL_T=setInterval(function(){if(document.hidden||BUSY)return;refresh()},8000)}
function stopPoll(){if(POLL_T){clearInterval(POLL_T);POLL_T=null}}
function boot(){
  ERRS=0;refresh();startPoll();
  api('engine/tick',{method:'POST',json:{}},function(j){ /* first kick after deploy/login */ refresh(); });
}
try{
if(TOKEN){$('login').hidden=true;$('app').hidden=false;$('tabs').hidden=false;boot()}
else{$('lg-phone').value='9101951141';setTimeout(function(){$('lg-pin').focus()},300)}
}catch(bootErr){
  var be=$('lg-err');if(be){be.textContent='প্রযুক্তিগত সমস্যা: '+(bootErr&&bootErr.message?bootErr.message:'অজানা')+' — পেজ রিফ্রেশ করুন (একবার ব্যাক করে আবার খুলুন)';be.style.display='block'}
  try{console.error(bootErr)}catch(e2){}
}
document.addEventListener('visibilitychange',function(){if(!document.hidden&&TOKEN)refresh()});
</script>
</body>
</html>`;

/* ============================================================
   PUBLIC STORE PAGE (no login — owner's real sales channel)
   ============================================================ */
const STORE_PAGE = `<!doctype html>
<html lang="bn">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#060a14">
<title>Power Income AI — স্টোর</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
:root{--bg:#060a14;--ln:rgba(255,255,255,.1);--tx:#eef2ff;--mu:#93a0c4;--vio:#7c5cff;--grn:#34d399}
body{font-family:'Hind Siliguri',-apple-system,'Segoe UI',system-ui,sans-serif;background:radial-gradient(900px 480px at 85% -8%,rgba(124,92,255,.16),transparent 60%),var(--bg);color:var(--tx);min-height:100vh;padding:22px 16px 60px;-webkit-tap-highlight-color:transparent}
.wrap{max-width:560px;margin:0 auto}
.logo{width:58px;height:58px;border-radius:17px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,var(--vio),#22d3ee);font-weight:800;font-size:18px;color:#fff;margin:0 auto 14px;font-family:Inter,system-ui,sans-serif}
h1{font-size:21px;text-align:center}
.sub{text-align:center;color:var(--mu);font-size:13px;margin:6px 0 20px;line-height:1.6}
.card{background:rgba(255,255,255,.05);border:1px solid var(--ln);border-radius:18px;padding:15px;margin-bottom:12px}
.card h3{font-size:15px}
.card p{color:var(--mu);font-size:12.5px;margin-top:5px;line-height:1.6}
.prow{display:flex;justify-content:space-between;align-items:center;margin-top:11px;gap:10px}
.price{font-weight:800;font-size:19px;color:#7ceec3;font-family:Inter,system-ui,sans-serif}
.btn{display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:12px;padding:11px 16px;font-size:13.5px;font-weight:700;font-family:inherit;cursor:pointer;min-height:42px}
.btn.p{background:linear-gradient(135deg,var(--vio),#4f46e5);color:#fff}
.btn.g{background:rgba(255,255,255,.06);border:1px solid var(--ln);color:var(--tx)}
.btn.gr{background:linear-gradient(135deg,var(--grn),#0ea5e9 140%);color:#05231b}
input{font-family:inherit;font-size:16px;width:100%;background:rgba(255,255,255,.06);border:1px solid var(--ln);color:var(--tx);border-radius:12px;padding:11px 13px;outline:none;margin-bottom:9px;-webkit-appearance:none}
.foot{color:var(--mu);font-size:11.5px;text-align:center;margin-top:22px;line-height:1.7}
.ok{border:1px solid rgba(52,211,153,.4);background:rgba(52,211,153,.08);color:#6ee7b7;border-radius:14px;padding:13px;font-size:13px;line-height:1.8}
.mut2{color:var(--mu);font-size:12px;line-height:1.7}
a{color:#22d3ee}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">PI</div>
  <h1>Power Income AI — স্টোর</h1>
  <p class="sub">AI-ভিত্তিক সার্ভিস — রিসার্চ, কনটেন্ট, ডেটা, কোডিং, অটোমেশন<br>পেমেন্ট সরাসরি মালিকের UPI-তে: <b id="upi-txt">—</b></p>
  <div id="list"><div class="mut2">লোড হচ্ছে…</div></div>
  <div class="foot">
    পেমেন্ট UPI অ্যাপে সরাসরি হয় — মালিক নিশ্চিত করলে তবেই অর্ডার ভেরিফায়েড হয়।<br>
    Razorpay এই সাইটে TEST মোডে আছে (স্যান্ডবক্স)। যোগাযোগ: মালিকের UPI ID ব্যবহার করুন।
  </div>
</div>
<script>
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function inr(n){return '₹'+Number(n||0).toLocaleString('en-IN')}
fetch('/api/pub/store',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
  document.getElementById('upi-txt').textContent=j.upiId||'—';
  var h='';
  (j.items||[]).forEach(function(it){
    h+='<div class="card"><h3>'+esc(it.title)+'</h3><p>'+esc(it.desc)+'</p><div class="prow"><div class="price">'+inr(it.price)+'</div><button class="btn p" data-b="'+it.id+'">অর্ডার করুন</button></div></div>';
  });
  document.getElementById('list').innerHTML=h||'<div class="mut2">এখনো কোনো প্রোডাক্ট নেই</div>';
  var bs=document.querySelectorAll('[data-b]');
  for(var i=0;i<bs.length;i++){bs[i].addEventListener('click',function(){order(this.getAttribute('data-b'))})}
}).catch(function(){document.getElementById('list').innerHTML='<div class="mut2">লোড ব্যর্থ — পেজ রিফ্রেশ করুন</div>'});
function order(itemId){
  var name=prompt('আপনার নাম:');if(!name)return;
  var phone=prompt('মোবাইল (ঐচ্ছিক):')||'';
  fetch('/api/pub/order',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemId:itemId,name:name,phone:phone})})
  .then(function(r){return r.json()}).then(function(j){
    if(j.error){alert(j.error);return}
    var o=j.order||{};
    var el=document.createElement('div');el.className='ok';
    el.innerHTML='<b>অর্ডার নেওয়া হয়েছে ✓</b><br>পরিমাণ: <b>'+inr(o.amount)+'</b><br>নিচের বাটনে চাপ দিলে UPI অ্যাপ খুলবে — পে করার পর মালিক যাচাই করে কাজ শুরু করবে।<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap"><a class="btn gr" href="'+o.upiLink+'">UPI অ্যাপে পে করুন</a></div>';
    document.querySelector('.wrap').insertBefore(el,document.getElementById('list'));
  }).catch(function(){alert('সমস্যা হয়েছে — আবার চেষ্টা করুন')});
}
</script>
</body>
</html>`;
