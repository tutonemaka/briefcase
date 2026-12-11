/* Briefcase: tasks, work hours and weekly timesheets.
   Works offline. Each phone keeps its own data; the two phones exchange
   tasks, timesheets and replies as share links (WhatsApp, Messenger, email). */
'use strict';

const KEY = 'briefcase.v2';
const ACTS = [['Banking', '🏦'], ['Filing applications', '📝'], ['Collecting payments', '💵'], ['Errands', '🚗'], ['Buying supplies', '🛒'],
  ['Office filing', '🗂️'], ['Post & courier', '📮'], ['Reception & phones', '☎️'], ['Cleaning', '🧹'], ['Other', '•']];
const CATEGORIES = ACTS.map(a => a[0]);
const actIcon = a => (ACTS.find(x => x[0] === a) || ['', '•'])[1];
const MONEY = {
  deposit: ['Deposited at the bank', 'Deposited', 'Bank and account', 'Deposit slip no.'],
  collected: ['Collected a cheque or payment', 'Collected', 'Collected from', 'Cheque or receipt no.'],
  fee: ['Paid with firm money', 'Paid (firm money)', 'Paid to', 'Receipt no.'],
  spent: ['Paid with my own money (repay me)', 'Paid (her money)', 'Shop or office', 'Receipt no.']
};
const ACT_MONEY = { 'Banking': 'deposit', 'Collecting payments': 'collected', 'Filing applications': 'fee', 'Buying supplies': 'spent' };
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return todayISO(new Date(y, m - 1, d + n)); };
const hm2min = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const min2hm = n => { n = ((n % 1440) + 1440) % 1440; return pad(Math.floor(n / 60)) + ':' + pad(n % 60); };
const spentOf = e => e.money && e.money.kind === 'spent' ? (Number(e.money.amount) || 0) : 0;
const absMin = (date, hm) => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d).getTime() / 60000 + hm2min(hm); };
const timeRange = e => `${fmtTime(e.start)} to ${fmtTime(e.end)}${e.endDate && e.endDate !== e.date ? ' (next day)' : ''}`;
function moneyLine(m) {
  if (!m || !m.kind || !Number(m.amount)) return '';
  return `${MONEY[m.kind][1]} ${money(Number(m.amount))}${m.party ? ' · ' + esc(m.party) : ''}${m.ref ? ' · ' + esc(m.ref) : ''}`;
}
const PRIORITY = { high: ['High', 'red'], normal: ['Normal', 'blue'], low: ['Low', ''] };

/* ---------- storage (this phone) ---------- */
const SB_URL = 'https://idbvphxaayuvnrtonetu.supabase.co';
const SB_KEY = 'sb_publishable_mWVBXOhJ12EujVapRckjyQ__QbcSgLa'; // publishable key: safe in the app; access is enforced by the database rules
const blank = () => ({
  role: null, me: null,
  settings: { rate: 20, staffName: 'Vakaola Maka', bossName: 'Tutone Maka' },
  tasks: [], entries: [], submissions: [], timer: null,
  base: {}, ver: {}, lastPull: null
});
let S;
try { S = Object.assign(blank(), JSON.parse(localStorage.getItem(KEY) || '{}')); }
catch (e) { S = blank(); }
S.settings = Object.assign(blank().settings, S.settings || {});
S.base = S.base || {}; S.ver = S.ver || {};
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { toast('Could not save: phone storage is full'); }
  scheduleSync();
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

/* ---------- sync with the office database ---------- */
// Every task, work entry, timesheet and the settings are rows in one table. Each phone keeps a full copy,
// sends its changes when it can, and pulls the other phone's changes. Works offline; catches up when back online.
const sb = window.supabase ? window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }) : null;
const SYNC = { busy: false, again: false, timer: null, channel: null, state: 'idle', err: '' };
const canon = v => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
  : JSON.stringify(v === undefined ? null : v);
const COLL = { task: 'tasks', entry: 'entries', sub: 'submissions' };
function localDocs() {
  const out = {};
  for (const [kind, arr] of Object.entries(COLL)) for (const o of S[arr]) out[kind + ':' + o.id] = { kind, id: o.id, data: o };
  if (isBoss()) out['settings:main'] = { kind: 'settings', id: 'main', data: { rate: Number(S.settings.rate) || 20 } };
  return out;
}
function pendingKeys() {
  const L = localDocs(), keys = [];
  for (const k in L) if (S.base[k] !== canon(L[k].data)) keys.push(k);
  for (const k in S.base) if (!L[k] && !k.startsWith('settings:') && S.base[k] !== null) keys.push(k);
  return keys;
}
function applyRow(row, force = false) {
  const key = row.kind + ':' + row.id;
  if (row.updated_at) S.ver[key] = row.updated_at;
  if (row.kind === 'settings') { if (row.data && row.data.rate) S.settings.rate = Number(row.data.rate); S.base[key] = isBoss() ? canon({ rate: Number(row.data.rate) }) : canon(row.data); return; }
  const arr = S[COLL[row.kind]]; if (!arr) return;
  const i = arr.findIndex(o => o.id === row.id);
  if (row.deleted) { if (i >= 0) arr.splice(i, 1); S.base[key] = null; return; }
  const mine = i >= 0 ? arr[i] : null;
  const dirty = !force && mine && S.base[key] !== canon(mine);
  let next = row.data;
  if (dirty) { // both phones changed it: keep the server's version, then re-apply the fields this phone changed
    let base = {}; try { base = S.base[key] ? JSON.parse(S.base[key]) : {}; } catch (e) {}
    next = Object.assign({}, row.data);
    for (const f of new Set([...Object.keys(mine), ...Object.keys(base)])) if (canon(mine[f]) !== canon(base[f])) next[f] = mine[f];
  }
  next.id = row.id;
  if (i >= 0) arr[i] = next; else arr.push(next);
  S.base[key] = canon(row.data);
}
async function pushChanges() {
  // Each change is saved only if the record has not changed on the server since this phone last saw it.
  // Otherwise it is reported as a conflict: the caller pulls, merges and tries again.
  const L = localDocs(), keys = pendingKeys(), conflicts = [];
  for (const key of keys) {
    const kind = key.split(':')[0], id = key.slice(key.indexOf(':') + 1), doc = L[key];
    const data = doc ? doc.data : {}, deleted = !doc, ver = S.ver[key];
    let res;
    if (!ver) {
      if (deleted) { delete S.base[key]; continue; }
      res = await sb.from('docs').insert({ kind, id, data, deleted: false }).select('updated_at');
      if (res.error && res.error.code === '23505') { conflicts.push(key); continue; }
    } else {
      res = await sb.from('docs').update({ data, deleted }).eq('kind', kind).eq('id', id).eq('updated_at', ver).select('updated_at');
    }
    if (res.error) {
      if (/row-level security|permission/i.test(res.error.message)) { conflicts.push(key); continue; }
      throw res.error;
    }
    if (!res.data || !res.data.length) { conflicts.push(key); continue; }
    S.base[key] = deleted ? null : canon(data); S.ver[key] = res.data[0].updated_at;
  }
  return conflicts;
}
async function revertToServer(keys) {
  // Changes the server keeps refusing (for example a timesheet only the employer may change) are undone on this phone.
  for (const key of keys) {
    const kind = key.split(':')[0], id = key.slice(key.indexOf(':') + 1);
    const { data, error } = await sb.from('docs').select('kind,id,data,deleted,updated_at').eq('kind', kind).eq('id', id);
    if (error) throw error;
    if (data.length) applyRow(data[0], true);
    else { const arr = S[COLL[kind]]; if (arr) { const i = arr.findIndex(o => o.id === id); if (i >= 0) arr.splice(i, 1); } delete S.base[key]; delete S.ver[key]; }
  }
  if (keys.length) toast('Some changes were not allowed and have been undone', 3500);
}
async function pullChanges() {
  let changed = 0;
  for (let page = 0; page < 50; page++) {
    let q = sb.from('docs').select('kind,id,data,deleted,updated_at').order('updated_at', { ascending: true }).limit(500);
    if (S.lastPull) q = q.gt('updated_at', S.lastPull);
    const { data, error } = await q; if (error) throw error;
    for (const row of data) { applyRow(row); S.lastPull = row.updated_at; changed++; }
    if (data.length < 500) break;
  }
  return changed;
}
async function syncNow() {
  if (!sb || !S.me || !navigator.onLine) { showSync(); return; }
  if (SYNC.busy) { SYNC.again = true; return; }
  SYNC.busy = true; SYNC.state = 'syncing'; showSync();
  try {
    let pulled = await pullChanges(), conflicts = [];
    for (let round = 0; round < 3; round++) {
      conflicts = await pushChanges();
      pulled += await pullChanges();
      if (!conflicts.length) break;
    }
    if (conflicts.length) { await revertToServer(conflicts); pulled++; }
    try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {}
    SYNC.state = 'ok'; SYNC.err = '';
    if (pulled && !document.body.classList.contains('has-sheet')) render();
  } catch (e) { SYNC.state = 'error'; SYNC.err = e.message || String(e); console.warn('Sync failed', e); }
  SYNC.busy = false; showSync();
  if (SYNC.again) { SYNC.again = false; syncNow(); }
}
function scheduleSync() { clearTimeout(SYNC.timer); SYNC.timer = setTimeout(syncNow, 700); showSync(); }
function showSync() {
  const n = $('#netStatus'); if (!n) return;
  n.style.display = S.me ? '' : 'none';
  const waiting = S.me ? pendingKeys().length : 0;
  let txt = 'Synced', bg = '#ffffff22';
  if (!navigator.onLine) { txt = waiting ? `Offline · ${waiting} waiting` : 'Offline'; bg = '#6b6f76'; }
  else if (SYNC.state === 'syncing') txt = 'Syncing…';
  else if (SYNC.state === 'error') { txt = 'Not synced'; bg = '#b3261e'; }
  else if (waiting) txt = `${waiting} waiting`;
  n.textContent = txt; n.style.background = bg; n.title = SYNC.err || '';
}
function listenLive() {
  if (!sb || SYNC.channel) return;
  SYNC.channel = sb.channel('briefcase-docs')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, () => scheduleSync())
    .subscribe();
}
addEventListener('online', () => { showSync(); syncNow(); });
addEventListener('offline', showSync);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60000);

/* ---------- sign in ---------- */
async function loadMember(session) {
  const email = (session.user.email || '').toLowerCase();
  const { data, error } = await sb.from('members').select('email,role,name');
  if (error) throw error;
  const me = data.find(m => m.email.toLowerCase() === email);
  if (!me) return null;
  const boss = data.find(m => m.role === 'boss'), staff = data.find(m => m.role === 'staff');
  if (S.me && S.me.email !== me.email) { const keep = S.timer; S = Object.assign(blank(), { timer: keep }); } // different person on this phone: start clean
  S.me = { email: me.email, name: me.name }; S.role = me.role;
  if (boss) S.settings.bossName = boss.name; if (staff) S.settings.staffName = staff.name;
  return me;
}
async function startSession(session) {
  try {
    const me = await loadMember(session);
    if (!me) { await sb.auth.signOut(); S.me = null; S.role = null; save(); render(); return toast('This email is not authorised for Briefcase'); }
    save(); render(); listenLive(); syncNow();
  } catch (e) { if (S.me) { render(); } else toast('Could not reach the office database. Check your internet.'); }
}
function signInView(mode = 'in') {
  $('#tabs').innerHTML = ''; $('#whoLabel').textContent = '';
  $('#view').innerHTML = `
  <div class="welcome"><img src="icons/icon-192.png" alt=""><h2>Mālō e lelei</h2>
    <p class="mute">${mode === 'up' ? 'Create your Briefcase login. Use the email Tutone registered for you.' : mode === 'reset' ? 'We will email you a link to set a new password.' : 'Sign in to Briefcase'}</p></div>
  <form class="card" id="authForm" autocomplete="on">
    <label for="aEmail">Email</label><input id="aEmail" type="email" autocomplete="username" required inputmode="email">
    ${mode === 'reset' ? '' : `<label for="aPass">Password</label><input id="aPass" type="password" autocomplete="${mode === 'up' ? 'new-password' : 'current-password'}" minlength="8" required>`}
    ${mode === 'up' ? '<p class="small mute">At least 8 characters.</p>' : ''}
    <div class="btns"><button class="btn gold block" type="submit">${mode === 'up' ? 'Create login' : mode === 'reset' ? 'Send reset link' : 'Sign in'}</button></div>
  </form>
  <p class="small" style="text-align:center">${mode === 'in' ? '<a href="#" data-m="up">First time? Create your login</a> · <a href="#" data-m="reset">Forgot password</a>' : '<a href="#" data-m="in">Back to sign in</a>'}</p>
  ${sb ? '' : '<p class="small" style="text-align:center;color:var(--red)">Connect to the internet once to sign in.</p>'}`;
  document.querySelectorAll('[data-m]').forEach(a => a.onclick = e => { e.preventDefault(); signInView(a.dataset.m); });
  $('#authForm').onsubmit = async e => {
    e.preventDefault(); if (!sb) return toast('No internet connection');
    const email = $('#aEmail').value.trim().toLowerCase(), pass = $('#aPass') ? $('#aPass').value : '';
    const btn = e.submitter || $('#authForm button'); btn.disabled = true;
    try {
      if (mode === 'up') {
        const { data, error } = await sb.auth.signUp({ email, password: pass, options: { emailRedirectTo: baseUrl() } });
        if (error) throw error;
        if (data.session) return startSession(data.session);
        openSheet(`<h2>Check your email</h2><p>We sent a confirmation link to <b>${esc(email)}</b>. Open it on this phone, then come back and sign in.</p><div class="btns"><button class="btn gold block" onclick="closeSheet();signInView('in')">OK</button></div>`);
      } else if (mode === 'reset') {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: baseUrl() });
        if (error) throw error;
        toast('If that email is registered, a reset link is on its way');
        signInView('in');
      } else {
        const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
        if (error) throw error;
        await startSession(data.session);
      }
    } catch (err) {
      const m = err.message || '';
      toast(/restricted|Database error/i.test(m) ? 'This email is not authorised for Briefcase'
        : /Invalid login/i.test(m) ? 'Wrong email or password'
        : /not confirmed/i.test(m) ? 'Please open the confirmation link in your email first'
        : m || 'Something went wrong', 4000);
    } finally { btn.disabled = false; }
  };
}
function newPasswordSheet() {
  openSheet(`<h2>Set a new password</h2><form id="npForm"><label for="np">New password</label><input id="np" type="password" autocomplete="new-password" minlength="8" required>
    <div class="btns"><button class="btn gold block" type="submit">Save password</button></div></form>`);
  $('#npForm').onsubmit = async e => { e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $('#np').value });
    if (error) return toast(error.message); closeSheet(); toast('Password updated'); };
}
async function signOut() {
  if (pendingKeys().length && !confirm('Some changes have not reached the office database yet. Sign out anyway? They will be lost.')) return;
  if (sb) await sb.auth.signOut().catch(() => {});
  const keep = S.timer; S = Object.assign(blank(), { timer: keep }); save(); render();
}

/* ---------- helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = n => String(n).padStart(2, '0');
const todayISO = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const nowHM = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso, withDay = true) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number); const dt = new Date(y, m - 1, d);
  return `${withDay ? DOW[dt.getDay()] + ' ' : ''}${d} ${MON[m - 1]} ${y}`;
}
function fmtTime(hm) { if (!hm) return ''; let [h, m] = hm.split(':').map(Number); const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; return `${h}:${pad(m)}${ap}`; }
const mins = (a, b) => { const [h1, m1] = a.split(':').map(Number), [h2, m2] = b.split(':').map(Number); return (h2 * 60 + m2) - (h1 * 60 + m1); };
const hrs = m => (m / 60);
const fmtHrs = m => { const h = Math.floor(m / 60), r = m % 60; return h ? `${h}h ${pad(r)}m` : `${r}m`; };
const money = n => 'T$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const isBoss = () => S.role === 'boss';
const staffFirst = () => (S.settings.staffName || 'Secretary').split(' ')[0];
const bossFirst = () => (S.settings.bossName || 'Employer').split(' ')[0];

function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms); }
function openSheet(html) { $('#sheetCard').innerHTML = html; $('#sheet').classList.remove('hidden'); document.body.classList.add('has-sheet'); $('#sheetCard').scrollTop = 0; }
function closeSheet() { $('#sheet').classList.add('hidden'); document.body.classList.remove('has-sheet'); $('#sheetCard').innerHTML = ''; }
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });

function totals(entries) {
  const m = entries.reduce((a, e) => a + e.minutes, 0);
  const spent = entries.reduce((a, e) => a + spentOf(e), 0);
  const sumKind = k => entries.reduce((a, e) => a + (e.money && e.money.kind === k ? Number(e.money.amount) || 0 : 0), 0);
  const pay = Math.round(hrs(m) * S.settings.rate * 100) / 100;
  return { minutes: m, spent, pay, total: pay + spent, deposit: sumKind('deposit'), collected: sumKind('collected'), fee: sumKind('fee') };
}

/* ---------- small helpers ---------- */
const baseUrl = () => location.href.split('#')[0].split('?')[0];
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('Copied'); }
  catch (e) { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Copied'); }
}
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ---------- navigation ---------- */
const TABS = {
  staff: [['today', '⏱', 'Today'], ['tasks', '✓', 'Tasks'], ['log', '📒', 'Log'], ['submit', '📤', 'Friday'], ['more', '⋯', 'More']],
  boss: [['tasks', '✓', 'Tasks'], ['review', '📥', 'Timesheets'], ['more', '⋯', 'More']]
};
let current = null;
function render(tab) {
  if (!S.role || !S.me) return signInView();
  const tabs = TABS[S.role];
  if (!tab || !tabs.some(t => t[0] === tab)) tab = current && tabs.some(t => t[0] === current) ? current : tabs[0][0];
  current = tab;
  $('#whoLabel').textContent = isBoss() ? `${S.settings.bossName} · Employer` : `${S.settings.staffName} · Secretary`;
  $('#tabs').innerHTML = tabs.map(([k, i, l]) => `<button data-tab="${k}" class="${k === tab ? 'on' : ''}"><span>${i}</span>${l}</button>`).join('');
  $('#tabs').querySelectorAll('button').forEach(b => b.onclick = () => render(b.dataset.tab));
  VIEWS[tab]();
  window.scrollTo(0, 0);
}

/* ---------- tasks (both roles) ---------- */
function taskCard(t) {
  const done = t.status === 'done';
  const [pl, pc] = PRIORITY[t.priority || 'normal'];
  const overdue = !done && t.due && t.due < todayISO();
  const logged = S.entries.filter(e => e.taskId === t.id).reduce((a, e) => a + e.minutes, 0);
  return `<div class="card task ${done ? 'done' : ''}">
    ${isBoss() ? `<span class="check ${done ? 'on' : ''}" style="cursor:default">${done ? '✓' : ''}</span>` : `<button class="check ${done ? 'on' : ''}" data-toggle="${t.id}" aria-label="Mark done">${done ? '✓' : ''}</button>`}
    <div class="grow" data-open="${t.id}" style="cursor:pointer">
      <div class="ttl">${t.act ? actIcon(t.act) + ' ' : ''}${esc(t.title)}</div>
      ${t.notes ? `<div class="small mute">${esc(t.notes)}</div>` : ''}
      <div class="small" style="margin-top:5px;display:flex;gap:6px;flex-wrap:wrap">
        ${t.priority && t.priority !== 'normal' ? `<span class="tag ${pc}">${pl}</span>` : ''}
        ${t.due ? `<span class="tag ${overdue ? 'red' : ''}">Due ${fmtDate(t.due)}</span>` : ''}
        ${done ? `<span class="tag green">Done${t.doneAt ? ' ' + fmtDate(todayISO(new Date(t.doneAt)), false) : ''}</span>` : ''}
        ${logged && !isBoss() ? `<span class="tag">${fmtHrs(logged)} logged</span>` : ''}
        ${S.base['task:' + t.id] !== canon(t) ? '<span class="tag amber">Waiting to sync</span>' : ''}
      </div>
      ${t.staffNote ? `<div class="small" style="margin-top:6px">💬 ${esc(t.staffNote)}</div>` : ''}
    </div></div>`;
}
function bindTaskCards() {
  document.querySelectorAll('[data-toggle]').forEach(b => b.onclick = () => {
    const t = S.tasks.find(x => x.id === b.dataset.toggle);
    if (t.status === 'done') { t.status = 'todo'; t.doneAt = null; }
    else { t.status = 'done'; t.doneAt = Date.now(); }
    t.staffUpdated = Date.now(); save(); render();
  });
  document.querySelectorAll('[data-open]').forEach(b => b.onclick = () => isBoss() ? taskForm(b.dataset.open) : staffTaskSheet(b.dataset.open));
}
function sortTasks(list) {
  const pr = { high: 0, normal: 1, low: 2 };
  return list.slice().sort((a, b) => (a.status === 'done') - (b.status === 'done') || (a.due || '9999').localeCompare(b.due || '9999') || pr[a.priority || 'normal'] - pr[b.priority || 'normal'] || a.created - b.created);
}

function viewTasks() {
  const live = S.tasks.filter(t => !t.deleted);
  const open = sortTasks(live.filter(t => t.status !== 'done'));
  const done = sortTasks(live.filter(t => t.status === 'done')).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 30);
  if (isBoss()) {
    $('#view').innerHTML = `
      <div class="row between"><h2>To-do list for ${esc(staffFirst())}</h2></div>
      <div class="btns" style="margin-top:0;margin-bottom:12px">
        <button class="btn gold grow" id="addT">+ New task</button>
      </div>
      ${open.length ? open.map(taskCard).join('') : '<div class="empty">No open tasks. Tap <b>+ New task</b>.</div>'}
      ${done.length ? `<h3>Done</h3>${done.map(taskCard).join('')}` : ''}
      <p class="mute small">New tasks appear on ${esc(staffFirst())}'s phone as soon as both phones are online, and her ticks and notes show up here.</p>`;
    $('#addT').onclick = () => taskForm();
  } else {
    $('#view').innerHTML = `
      <h2>My tasks</h2>
      ${open.length ? open.map(taskCard).join('') : `<div class="empty">No tasks yet.<br>Tasks from ${esc(bossFirst())} appear here automatically.</div>`}
      ${done.length ? `<h3>Done</h3>${done.map(taskCard).join('')}` : ''}`;
  }
  bindTaskCards();
}

function taskForm(id) {
  const t = id ? S.tasks.find(x => x.id === id) : { title: '', notes: '', due: '', priority: 'normal', act: '' };
  const SUGG = ['Deposit cheques at the bank', 'Pick up cheque from client', 'Collect payment from client', 'Lodge passport application at Immigration',
    'Property search at Ministry of Lands', 'File documents at the Supreme Court registry', 'Pay filing fee', 'Post letters', 'Buy office supplies', 'Clean the office'];
  openSheet(`
    <h2>${id ? 'Edit task' : 'New task'}</h2>
    <label>Task</label><input id="tTitle" list="tSugg" value="${esc(t.title)}" placeholder="e.g. Deposit the Noall cheque at ANZ">
    <datalist id="tSugg">${SUGG.map(x => `<option value="${esc(x)}">`).join('')}</datalist>
    <label>Type of work</label>
    <div class="chips" id="tActs">${ACTS.map(([a, i]) => `<button type="button" data-act="${esc(a)}" class="${t.act === a ? 'on' : ''}">${i} ${esc(a)}</button>`).join('')}</div>
    <label>Instructions (optional)</label><textarea id="tNotes" placeholder="Details, where to go, what to buy, budget…">${esc(t.notes)}</textarea>
    <div class="grid2">
      <div><label>Due date</label><input type="date" id="tDue" value="${esc(t.due)}"></div>
      <div><label>Priority</label><select id="tPri">${Object.entries(PRIORITY).map(([k, [l]]) => `<option value="${k}" ${t.priority === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    ${id && t.status === 'done' ? `<label style="display:flex;gap:8px;align-items:center;color:var(--ink)"><input type="checkbox" id="tReopen" style="width:auto"> Not done properly: send it back to her list</label>` : ''}
    ${t.staffNote ? `<div class="card small" style="margin-top:10px">💬 ${esc(staffFirst())}: ${esc(t.staffNote)}</div>` : ''}
    <div class="btns">
      <button class="btn gold grow" id="tSave">Save</button>
      ${id ? '<button class="btn red" id="tDel">Delete</button>' : ''}
      <button class="btn ghost" onclick="closeSheet()">Cancel</button>
    </div>`);
  $('#tTitle').focus();
  let tAct = t.act || '';
  $('#tActs').onclick = ev => { const b = ev.target.closest('button'); if (!b) return; tAct = tAct === b.dataset.act ? '' : b.dataset.act; document.querySelectorAll('#tActs button').forEach(x => x.classList.toggle('on', x.dataset.act === tAct)); };
  $('#tTitle').oninput = () => { if (tAct) return; const v = $('#tTitle').value.toLowerCase();
    const g = /bank|deposit/.test(v) ? 'Banking' : /cheque|payment|collect/.test(v) ? 'Collecting payments' : /passport|application|search|registry|lodge|file at|filing fee/.test(v) ? 'Filing applications' : /buy|supplies|toner|paper/.test(v) ? 'Buying supplies' : /post|courier|dhl/.test(v) ? 'Post & courier' : /clean/.test(v) ? 'Cleaning' : '';
    document.querySelectorAll('#tActs button').forEach(x => x.classList.toggle('on', x.dataset.act === g)); $('#tActs').dataset.guess = g; };
  $('#tSave').onclick = () => {
    const title = $('#tTitle').value.trim(); if (!title) return toast('Type the task first');
    const now = Date.now();
    const data = { title, act: tAct || $('#tActs').dataset.guess || '', notes: $('#tNotes').value.trim(), due: $('#tDue').value, priority: $('#tPri').value, bossUpdated: now };
    if (id) { Object.assign(t, data); if ($('#tReopen') && $('#tReopen').checked) { t.reopen = now; t.status = 'todo'; t.doneAt = null; } }
    else S.tasks.push(Object.assign({ id: uid(), created: now, status: 'todo' }, data));
    save(); closeSheet(); render('tasks'); toast(navigator.onLine ? 'Saved' : 'Saved. It will reach her phone when you are back online');
  };
  if (id) $('#tDel').onclick = () => {
    if (!confirm('Delete this task? It is also removed from her list.')) return;
    S.tasks = S.tasks.filter(x => x.id !== id); save(); closeSheet(); render('tasks');
  };
}

function staffTaskSheet(id) {
  const t = S.tasks.find(x => x.id === id);
  const logs = S.entries.filter(e => e.taskId === id);
  openSheet(`
    <h2>${esc(t.title)}</h2>
    ${t.notes ? `<p>${esc(t.notes)}</p>` : ''}
    <p class="small mute">${t.due ? 'Due ' + fmtDate(t.due) + ' · ' : ''}${PRIORITY[t.priority || 'normal'][0]} priority</p>
    <label>Note for ${esc(bossFirst())} (optional)</label>
    <textarea id="sNote" placeholder="e.g. Ministry closed, will go back Monday">${esc(t.staffNote || '')}</textarea>
    ${logs.length ? `<h3>Time logged</h3>${logs.map(e => `<div class="small">${fmtDate(e.date)} · ${fmtTime(e.start)} to ${fmtTime(e.end)} · ${fmtHrs(e.minutes)}</div>`).join('')}` : ''}
    <div class="btns">
      <button class="btn gold grow" id="sTimer">▶ Start timer</button>
      <button class="btn grow" id="sLog">Log time</button>
      <button class="btn ${t.status === 'done' ? 'ghost' : 'green'} grow" id="sDone">${t.status === 'done' ? 'Mark not done' : 'Mark done'}</button>
    </div>
    <div class="btns"><button class="btn ghost block" id="sClose">Save and close</button></div>`);
  const keep = () => { const n = $('#sNote').value.trim(); if (n !== (t.staffNote || '')) { t.staffNote = n; t.staffUpdated = Date.now(); } save(); };
  $('#sClose').onclick = () => { keep(); closeSheet(); render(); };
  $('#sDone').onclick = () => { keep(); if (t.status === 'done') { t.status = 'todo'; t.doneAt = null; } else { t.status = 'done'; t.doneAt = Date.now(); } t.staffUpdated = Date.now(); save(); closeSheet(); render(); };
  $('#sLog').onclick = () => { keep(); entryForm(null, { taskId: id }); };
  $('#sTimer').onclick = () => { keep(); if (S.timer) { closeSheet(); render('today'); return toast('A timer is already running'); } startTimerSheet(id); };
}

/* ---------- secretary: today + timer ---------- */
let tick;
function clockText(start) { const s = Math.max(0, Math.floor((Date.now() - start) / 1000)); return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`; }
function viewToday() {
  clearInterval(tick);
  const today = todayISO();
  const todays = S.entries.filter(e => e.date === today).sort((a, b) => a.start.localeCompare(b.start));
  const tt = totals(todays);
  const open = sortTasks(S.tasks.filter(t => !t.deleted && t.status !== 'done')).slice(0, 5);
  const r = S.timer;
  const rt = r && r.taskId && S.tasks.find(t => t.id === r.taskId);
  $('#view').innerHTML = `
    ${r ? `<div class="card runcard"><div class="ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" class="rtrack"/><circle cx="60" cy="60" r="52" class="rprog" id="rprog" pathLength="100"/></svg><div class="rclock" id="clock">${clockText(r.start)}</div></div>
        <div class="grow"><div class="small mute">Working since ${fmtTime(nowHM(new Date(r.start)))}</div>
        <div style="font-weight:700;font-size:17px;margin:2px 0">${r.act ? actIcon(r.act) + ' ' + esc(r.act) : 'Work'}</div>
        ${rt ? `<div class="small">✓ ${esc(rt.title)}</div>` : ''}${r.note ? `<div class="small mute">${esc(r.note)}</div>` : ''}
        <div class="btns"><button class="btn gold" id="stopT">■ Stop and log</button><button class="btn ghost sm" id="discT">Discard</button></div></div></div>`
      : `<div class="card"><div class="qbar"><div class="grow"><div class="small mute">${fmtDate(today)}</div><b>Ready to start?</b></div>
        <button class="qplay" id="startT" aria-label="Start timer">▶</button></div>
        <button class="btn ghost block" id="addE" style="margin-top:10px">+ Log time I already worked</button></div>`}
    <div class="card stat"><div><b>${fmtHrs(tt.minutes)}</b><span class="small mute">Today</span></div>
      <div><b>${money(tt.pay)}</b><span class="small mute">Earned today</span></div>
      <div><b>${money(totals(S.entries.filter(e => !e.submissionId)).total)}</b><span class="small mute">To submit</span></div></div>
    <h3>Today's work</h3>
    ${todays.length ? todays.map(entryCard).join('') : '<div class="empty">Nothing logged today yet.</div>'}
    <h3>Next tasks</h3>
    ${open.length ? open.map(taskCard).join('') : '<div class="empty">No open tasks.</div>'}`;
  bindEntryCards(); bindTaskCards();
  if (r) {
    const upd = () => { const c = $('#clock'); if (c) c.textContent = clockText(r.start);
      const p = $('#rprog'); if (p) p.style.strokeDashoffset = String(100 - (Math.floor((Date.now() - r.start) / 1000) % 3600) / 36); };
    upd(); tick = setInterval(upd, 1000);
    $('#stopT').onclick = () => {
      clearInterval(tick);
      const st = new Date(r.start), m = Math.max(1, Math.round((Date.now() - r.start) / 60000));
      entryForm(null, { date: todayISO(st), start: nowHM(st), minutes: m, taskId: r.taskId, act: r.act, note: r.note, fromTimer: true });
    };
    $('#discT').onclick = () => { if (confirm('Throw away this timer? No time will be logged.')) { S.timer = null; save(); render('today'); } };
  } else {
    $('#startT').onclick = () => startTimerSheet();
    $('#addE').onclick = () => entryForm();
  }
}
function startTimerSheet(taskId) {
  const open = sortTasks(S.tasks.filter(t => !t.deleted && t.status !== 'done'));
  const T = { act: '', taskId: taskId || '' };
  const t0 = taskId && S.tasks.find(t => t.id === taskId); if (t0 && t0.act) T.act = t0.act;
  openSheet(`<h2>Start work</h2>
    <div class="sec"><h4>What are you doing?</h4><div class="chips" id="tmActs">${ACTS.map(([a, i]) => `<button type="button" data-act="${esc(a)}" class="${T.act === a ? 'on' : ''}">${i} ${esc(a)}</button>`).join('')}</div></div>
    ${open.length ? `<label>Task from the list (optional)</label><select id="tmTask"><option value="">None</option>${open.map(t => `<option value="${t.id}" ${T.taskId === t.id ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select>` : ''}
    <label>Note (optional)</label><input id="tmNote" placeholder="e.g. Going to ANZ to deposit cheques">
    <div class="btns"><button class="btn gold grow" id="tmGo">▶ Start timer</button><button class="btn ghost" onclick="closeSheet()">Cancel</button></div>`);
  $('#tmActs').onclick = ev => { const b = ev.target.closest('button'); if (!b) return; T.act = b.dataset.act; document.querySelectorAll('#tmActs button').forEach(x => x.classList.toggle('on', x === b)); };
  if ($('#tmTask')) $('#tmTask').onchange = () => { const t = S.tasks.find(x => x.id === $('#tmTask').value); if (t && t.act && !T.act) { T.act = t.act; document.querySelectorAll('#tmActs button').forEach(x => x.classList.toggle('on', x.dataset.act === T.act)); } };
  $('#tmGo').onclick = () => { S.timer = { start: Date.now(), act: T.act, taskId: ($('#tmTask') && $('#tmTask').value) || null, note: $('#tmNote').value.trim() }; save(); closeSheet(); render('today'); };
}

/* ---------- entries ---------- */
function entryCard(e) {
  const t = e.taskId && S.tasks.find(x => x.id === e.taskId);
  const sub = e.submissionId && S.submissions.find(s => s.id === e.submissionId);
  return `<div class="card entry" data-entry="${e.id}" style="cursor:pointer">
    <div class="row" style="align-items:flex-start;gap:12px">
    <div class="tdur"><b>${(e.minutes / 60).toFixed(1)}</b><span>hours</span></div>
    <div class="grow">
    <div class="row between"><b>${actIcon(e.category)} ${esc(e.category)}</b><span class="small">${money(hrs(e.minutes) * S.settings.rate)}</span></div>
    <div class="small mute">${timeRange(e)}${t ? ` · ✓ ${esc(t.title)}` : ''}</div>
    <div style="margin-top:3px">${esc(e.description)}</div>
    ${moneyLine(e.money) ? `<div class="small" style="margin-top:4px">💰 ${moneyLine(e.money)}</div>` : ''}
    ${sub ? `<div class="small mute" style="margin-top:4px">Submitted ${fmtDate(todayISO(new Date(sub.created)), false)}</div>` : ''}
  </div></div></div>`;
}
function bindEntryCards() { document.querySelectorAll('[data-entry]').forEach(c => c.onclick = () => entryForm(c.dataset.entry)); }

function entryForm(id, preset = {}) {
  const e = id ? S.entries.find(x => x.id === id) : null;
  const locked = !!(e && e.submissionId);
  const presetTask = preset.taskId && S.tasks.find(t => t.id === preset.taskId);
  let F;
  if (e) F = { date: e.date, s: hm2min(e.start), dur: e.minutes, act: e.category, taskId: e.taskId, desc: e.description, money: e.money ? Object.assign({}, e.money) : null, done: false };
  else {
    const n = new Date(), nowM = n.getHours() * 60 + n.getMinutes();
    const dur = preset.minutes || 60;
    F = { date: preset.date || todayISO(), s: preset.start != null ? hm2min(preset.start) : Math.floor((nowM - dur) / 5) * 5, dur,
      act: preset.act || (presetTask && presetTask.act) || '', taskId: preset.taskId || null, desc: preset.note || '', money: null, done: false };
    if (!preset.start && F.s + F.dur > nowM) F.dur = Math.max(5, nowM - F.s);
    if (F.act && ACT_MONEY[F.act]) F.money = { kind: ACT_MONEY[F.act], amount: '', ref: '', party: '' };
  }
  F.pick = null;
  const norm0 = () => { while (F.s < 0) { F.s += 1440; F.date = addDays(F.date, -1); } while (F.s >= 1440) { F.s -= 1440; F.date = addDays(F.date, 1); } };
  norm0();
  const endAbs = () => F.s + F.dur;
  const endDate = () => addDays(F.date, Math.floor(endAbs() / 1440));
  const tasks = sortTasks(S.tasks.filter(t => !t.deleted && (t.status !== 'done' || t.id === F.taskId)));

  openSheet(`
    <div class="row between"><h2 style="margin:0">${id ? 'Work entry' : 'Log work'}</h2><button class="btn ghost sm" id="eX">✕</button></div>
    ${locked ? `<p class="small"><span class="tag amber">Already submitted to ${esc(bossFirst())}. It can only be changed if he sends it back.</span></p>` : ''}
    <div class="sec"><h4>What did you do?</h4>
      <div class="chips" id="eActs">${ACTS.map(([a, i]) => `<button type="button" data-act="${esc(a)}">${i} ${esc(a)}</button>`).join('')}</div>
      ${tasks.length ? `<label>Task from the list (optional)</label><select id="eTask"><option value="">None</option>${tasks.map(t => `<option value="${t.id}" ${F.taskId === t.id ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select>` : ''}
      <label id="eDoneRow" class="tog ${F.taskId && !id ? '' : 'hidden'}"><input type="checkbox" id="eDone"><span></span>This task is now finished</label>
    </div>
    <div class="sec"><h4>When</h4><div id="eWhen"></div><div id="ePick"></div><div id="eDial"></div></div>
    <div class="sec"><h4>Details</h4>
      <textarea id="eDesc" placeholder="e.g. Took Elyana's passport application to Immigration, paid the fee, got receipt">${esc(F.desc)}</textarea></div>
    <div class="sec"><h4>Money</h4>
      <div class="chips" id="eMoneyK"><button type="button" data-k="">None</button>${Object.entries(MONEY).map(([k, v]) => `<button type="button" data-k="${k}">${esc(v[0])}</button>`).join('')}</div>
      <div id="eMoney"></div></div>
    <div class="sfoot"><div id="eSum" class="grow small"></div>
      ${id && !locked ? '<button class="btn red" id="eDel">Delete</button>' : ''}
      ${locked ? '<button class="btn ghost" id="eClose">Close</button>' : '<button class="btn gold" id="eSave">Save</button>'}</div>`);

  const sum = () => { $('#eSum').innerHTML = `<b>${fmtHrs(F.dur)}</b> · ${money(hrs(F.dur) * S.settings.rate)}<br><span class="mute">${fmtDate(F.date)}</span>`; };
  const rActs = () => document.querySelectorAll('#eActs button').forEach(b => b.classList.toggle('on', b.dataset.act === F.act));
  $('#eActs').onclick = ev => { const b = ev.target.closest('button'); if (!b || locked) return;
    F.act = b.dataset.act;
    if (!F.money || !Number(F.money.amount)) F.money = ACT_MONEY[F.act] ? { kind: ACT_MONEY[F.act], amount: '', ref: '', party: '' } : null;
    rActs(); rMoney(); };
  if ($('#eTask')) $('#eTask').onchange = () => { F.taskId = $('#eTask').value || null; const t = S.tasks.find(x => x.id === F.taskId);
    $('#eDoneRow').classList.toggle('hidden', !t);
    if (t && t.act && !F.act) { F.act = t.act; rActs(); }
    if (t && !$('#eDesc').value.trim()) $('#eDesc').value = t.title; };

  /* money */
  const rMoney = () => {
    document.querySelectorAll('#eMoneyK button').forEach(b => b.classList.toggle('on', (F.money ? F.money.kind : '') === b.dataset.k));
    const el = $('#eMoney');
    if (!F.money) { el.innerHTML = ''; return; }
    const M = MONEY[F.money.kind];
    el.innerHTML = `<div class="grid3" style="margin-top:6px">
      <div><label>Amount (T$)</label><input type="number" inputmode="decimal" min="0" step="0.01" id="mAmt" value="${esc(F.money.amount)}" placeholder="0.00"></div>
      <div><label>${M[2]}</label><input id="mParty" value="${esc(F.money.party)}"></div>
      <div><label>${M[3]}</label><input id="mRef" value="${esc(F.money.ref)}"></div></div>
      ${F.money.kind === 'spent' ? '<p class="small mute">This is added to her pay so she is repaid. Keep the receipt.</p>' : '<p class="small mute">Recorded on the timesheet for the firm\'s records. It is not added to her pay.</p>'}`;
    ['mAmt', 'mParty', 'mRef'].forEach(k => $('#' + k).oninput = () => { F.money.amount = $('#mAmt').value; F.money.party = $('#mParty').value; F.money.ref = $('#mRef').value; });
    if (locked) el.querySelectorAll('input').forEach(x => x.disabled = true);
  };
  $('#eMoneyK').onclick = ev => { const b = ev.target.closest('button'); if (!b || locked) return;
    const k = b.dataset.k; F.money = k ? Object.assign({ amount: '', ref: '', party: '' }, F.money || {}, { kind: k }) : null; rMoney(); };

  /* when: time and date pills */
  const shortD = d => d === todayISO() ? 'Today' : d === addDays(todayISO(), -1) ? 'Yesterday' : fmtDate(d).replace(/ \d{4}$/, '');
  const rWhen = () => {
    const pill = (k, txt, lab) => `<button type="button" class="pill ${F.pick === k ? 'on' : ''}" data-p="${k}" aria-label="${lab}">${txt}</button>`;
    $('#eWhen').innerHTML = `<div class="tline">${pill('st', fmtTime(min2hm(F.s)), 'Start time')}${pill('sd', shortD(F.date), 'Start date')}<span class="arrow">→</span>${pill('et', fmtTime(min2hm(endAbs())), 'Finish time')}${pill('ed', shortD(endDate()), 'Finish date')}</div>`;
  };
  $('#eWhen').onclick = ev => { const b = ev.target.closest('[data-p]'); if (!b || locked) return;
    F.pick = F.pick === b.dataset.p ? null : b.dataset.p; F.cal = F.pick === 'ed' ? endDate() : F.date; rWhen(); rPick(); };
  const rPick = () => {
    const el = $('#ePick'), k = F.pick;
    if (!k) { el.innerHTML = ''; return; }
    if (k === 'st' || k === 'et') {
      const v = min2hm(k === 'st' ? F.s : endAbs());
      el.innerHTML = `<div class="pickbox"><div class="tpick">${tpMarkup('wp')}</div><button type="button" class="btn ghost sm" data-done="1">Done</button></div>`;
      setupTP('wp', v, nv => {
        const mv = hm2min(nv);
        if (k === 'st') { const endFix = endAbs(); F.s = mv; F.dur = endFix - F.s; if (F.dur < 1) F.dur += 1440; if (F.dur > 1440) F.dur -= 1440; }
        else { let d = mv - F.s; while (d <= 0) d += 1440; F.dur = d; }
        norm0(); rWhen(); rDial(); sum();
      });
      el.querySelector('[data-done]').onclick = () => { F.pick = null; rWhen(); rPick(); };
      return;
    }
    const sel = k === 'sd' ? F.date : endDate();
    const [cy, cm] = F.cal.split('-').map(Number); const first = `${cy}-${pad(cm)}-01`; const d0 = new Date(cy, cm - 1, 1);
    const dim = new Date(cy, cm, 0).getDate();
    const logged = new Set(S.entries.map(x => x.date));
    let cells = ''; for (let i = 0; i < (d0.getDay() + 6) % 7; i++) cells += '<span></span>';
    for (let i = 0; i < dim; i++) { const d = addDays(first, i); cells += `<button type="button" data-d="${d}" class="${d === sel ? 'sel' : ''} ${d === todayISO() ? 'today' : ''} ${logged.has(d) ? 'has' : ''}" ${d > todayISO() ? 'disabled' : ''}>${i + 1}</button>`; }
    el.innerHTML = `<div class="pickbox">
      ${k === 'sd' ? `<div class="chips" style="margin-bottom:10px">${[[todayISO(), 'Today'], [addDays(todayISO(), -1), 'Yesterday'], [addDays(todayISO(), -2), DOW[new Date(Date.now() - 2 * 864e5).getDay()]]].map(([d, l]) => `<button type="button" data-d="${d}" class="${sel === d ? 'on' : ''}">${l}</button>`).join('')}</div>` : ''}
      <div class="pcal"><div class="pcalh"><button type="button" class="nav" data-cm="-1" aria-label="Previous month">‹</button><b>${MON[cm - 1]} ${cy}</b><button type="button" class="nav" data-cm="1" aria-label="Next month">›</button></div>
      <div class="mh">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => `<span>${x}</span>`).join('')}</div><div class="pg">${cells}</div></div></div>`;
    el.onclick = ev => { const b = ev.target.closest('button'); if (!b) return;
      if (b.dataset.cm) { const d = new Date(cy, cm - 1 + Number(b.dataset.cm), 1); F.cal = todayISO(d); rPick(); return; }
      if (b.dataset.d) {
        if (k === 'sd') F.date = b.dataset.d;
        else { const diff = Math.round((absMin(b.dataset.d, '00:00') - absMin(F.date, '00:00')) / 1440); const nd = diff * 1440 + (endAbs() % 1440) - F.s;
          if (nd <= 0) return toast('The finish must be after the start'); F.dur = nd; }
        norm0(); F.pick = null; rWhen(); rPick(); rDial(); sum();
      } };
  };

  /* dial: one full turn is one hour. Drag the gold handle to wind the finish forward or back, the outlined handle for the start. */
  const P = a => [120 + 98 * Math.sin(a * Math.PI / 180), 120 - 98 * Math.cos(a * Math.PI / 180)];
  const arcPath = () => { const sa = (F.s % 60) * 6, ea = (endAbs() % 60) * 6, laps = Math.floor(F.dur / 60);
    let sweep = (ea - sa + 360) % 360; if (sweep === 0) sweep = laps ? 0 : 360;
    const [sx, sy] = P(sa), [ex, ey] = P(ea);
    const d = sweep >= 359.9 ? `M${sx} ${sy} A98 98 0 1 1 ${P(sa + 359.9)[0]} ${P(sa + 359.9)[1]}` : sweep > 0 ? `M${sx} ${sy} A98 98 0 ${sweep > 180 ? 1 : 0} 1 ${ex} ${ey}` : '';
    return { d, sx, sy, ex, ey, laps }; };
  const rDial = () => {
    const A = arcPath(), h = Math.floor(F.dur / 60), m = F.dur % 60;
    $('#eDial').innerHTML = `<div class="dialwrap"><div class="dial" id="dial" tabindex="0" role="slider" aria-label="Time worked" aria-valuetext="${fmtHrs(F.dur)}"><svg viewBox="0 0 240 240" id="dsvg">
      <circle cx="120" cy="120" r="98" class="dtrack"/>${A.laps ? '<circle cx="120" cy="120" r="98" class="dlap"/>' : ''}
      ${[...Array(60)].map((_, i) => { const a = i * 6 * Math.PI / 180, L = i % 5 === 0 ? (i % 15 === 0 ? 12 : 8) : 4; return `<line x1="${120 + 80 * Math.sin(a)}" y1="${120 - 80 * Math.cos(a)}" x2="${120 + (80 - L) * Math.sin(a)}" y2="${120 - (80 - L) * Math.cos(a)}" class="${i % 5 === 0 ? 'dtickM' : 'dtick'}"/>`; }).join('')}
      <path d="${A.d}" class="darc"/>
      ${[...Array(Math.min(A.laps, 12))].map((_, i) => { const a = i * 30 * Math.PI / 180; return `<circle cx="${120 + 60 * Math.sin(a)}" cy="${120 - 60 * Math.cos(a)}" r="3.5" class="dlapdot"/>`; }).join('')}
      <g class="kn ks" transform="translate(${A.sx} ${A.sy})"><circle r="15"/><path d="M-4 -6 L7 0 L-4 6 Z"/></g>
      <g class="kn ke" transform="translate(${A.ex} ${A.ey})"><circle r="15"/><rect x="-5" y="-5" width="10" height="10" rx="1.5"/></g></svg>
      <div class="dcenter"><b id="dTxt">${h}:${pad(m)}</b><span>hours worked</span></div></div>
      <div class="dside"><div class="small mute">Wind the <b>solid silver</b> handle round to set when you finished, or the <b>outlined</b> handle for when you started. One full turn is one hour; each dot inside is a full hour.</div>
      <div class="chips">${[[15, '15m'], [30, '30m'], [45, '45m'], [60, '1h'], [90, '1½h'], [120, '2h'], [180, '3h'], [240, '4h']].map(([v, l]) => `<button type="button" data-q="${v}" class="${F.dur === v ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>`;
    if (locked) return;
    const svg = $('#dsvg'); let drag = null, lastA = 0, acc = 0;
    const ang = ev => { const r = svg.getBoundingClientRect(); let a = Math.atan2(ev.clientX - r.left - r.width / 2, -(ev.clientY - r.top - r.height / 2)) * 180 / Math.PI; return a < 0 ? a + 360 : a; };
    const xy = ev => { const r = svg.getBoundingClientRect(); return [(ev.clientX - r.left) / r.width * 240, (ev.clientY - r.top) / r.height * 240]; };
    svg.addEventListener('pointerdown', ev => { const A2 = arcPath(); const [x, y] = xy(ev);
      drag = Math.hypot(x - A2.ex, y - A2.ey) <= Math.hypot(x - A2.sx, y - A2.sy) + 4 ? 'e' : 's';
      lastA = ang(ev); acc = 0; svg.setPointerCapture(ev.pointerId); ev.preventDefault(); });
    svg.addEventListener('pointermove', ev => { if (!drag) return; const a = ang(ev); let d = a - lastA; if (d > 180) d -= 360; if (d < -180) d += 360; lastA = a; acc += d / 6;
      const step = Math.trunc(acc); if (!step) return; acc -= step;
      if (drag === 'e') F.dur = Math.max(1, Math.min(16 * 60, F.dur + step));
      else { if (F.dur - step < 1 || F.dur - step > 16 * 60) return; F.s += step; F.dur -= step; }
      norm0(); fast(); });
    const end = () => { if (drag) { drag = null; rDial(); rWhen(); sum(); } };
    svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
    $('#dial').addEventListener('keydown', ev => { const k = ev.key;
      if (k === 'ArrowUp' || k === 'ArrowRight') F.dur += 1; else if (k === 'ArrowDown' || k === 'ArrowLeft') F.dur = Math.max(1, F.dur - 1); else return;
      ev.preventDefault(); rDial(); rWhen(); sum(); $('#dial').focus(); });
    $('#eDial').querySelectorAll('[data-q]').forEach(b => b.onclick = () => { F.dur = Number(b.dataset.q); rDial(); rWhen(); sum(); });
  };
  let raf = 0;
  const fast = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0;
    const svg = $('#dsvg'); if (!svg) return; const A = arcPath();
    svg.querySelector('.darc').setAttribute('d', A.d);
    svg.querySelector('.ks').setAttribute('transform', `translate(${A.sx} ${A.sy})`);
    svg.querySelector('.ke').setAttribute('transform', `translate(${A.ex} ${A.ey})`);
    let lap = svg.querySelector('.dlap');
    if (A.laps && !lap) { lap = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); lap.setAttribute('cx', 120); lap.setAttribute('cy', 120); lap.setAttribute('r', 98); lap.setAttribute('class', 'dlap'); svg.insertBefore(lap, svg.children[1]); }
    if (!A.laps && lap) lap.remove();
    svg.querySelectorAll('.dlapdot').forEach(x => x.remove());
    for (let i = 0; i < Math.min(A.laps, 12); i++) { const a = i * 30 * Math.PI / 180, c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('cx', 120 + 60 * Math.sin(a)); c.setAttribute('cy', 120 - 60 * Math.cos(a)); c.setAttribute('r', 3.5); c.setAttribute('class', 'dlapdot'); svg.insertBefore(c, svg.querySelector('.ks')); }
    $('#dTxt').textContent = `${Math.floor(F.dur / 60)}:${pad(F.dur % 60)}`; rWhen(); sum(); }); };

  rActs(); rMoney(); rWhen(); rPick(); rDial(); sum();
  if (locked) document.querySelectorAll('#sheetCard textarea, #sheetCard select').forEach(x => x.disabled = true);

  const close = () => { closeSheet(); if (preset.fromTimer) render('today'); };
  $('#eX').onclick = close;
  if ($('#eClose')) $('#eClose').onclick = close;
  if (!locked) $('#eSave').onclick = () => {
    const desc = $('#eDesc').value.trim();
    if (!F.act) return toast('Choose what kind of work it was');
    if (!desc) { $('#eDesc').focus(); return toast('Say what you did'); }
    if (F.dur < 1) return toast('Set how long you worked');
    if (F.dur > 16 * 60) return toast('That is over 16 hours. Please check the times');
    const startAbs = absMin(F.date, min2hm(F.s)), endA = startAbs + F.dur;
    if (endA > Date.now() / 60000 + 5) return toast('The finish time is in the future');
    if (F.money && !(Number(F.money.amount) > 0)) return toast('Enter the amount of money, or choose None');
    const clash = S.entries.find(x => x.id !== id && (() => { const a = absMin(x.date, x.start); return startAbs < a + x.minutes && a < endA; })());
    if (clash && !confirm(`This overlaps another entry (${fmtDate(clash.date, false)}, ${timeRange(clash)}). Save anyway?`)) return;
    const d = { date: F.date, start: min2hm(F.s), end: min2hm(endAbs()), endDate: endDate(), minutes: F.dur, category: F.act, taskId: F.taskId || null,
      description: desc, money: F.money ? { kind: F.money.kind, amount: Math.round(Number(F.money.amount) * 100) / 100, party: (F.money.party || '').trim(), ref: (F.money.ref || '').trim() } : null };
    if (id) Object.assign(e, d, { updated: Date.now() });
    else S.entries.push(Object.assign({ id: uid(), created: Date.now(), submissionId: null }, d));
    if ($('#eDone') && $('#eDone').checked && d.taskId) { const t = S.tasks.find(x => x.id === d.taskId); if (t) { t.status = 'done'; t.doneAt = Date.now(); t.staffUpdated = Date.now(); } }
    if (preset.fromTimer) S.timer = null;
    save(); closeSheet(); render(); toast('Saved');
  };
  if (id && !locked) $('#eDel').onclick = () => { if (confirm('Delete this entry?')) { S.entries = S.entries.filter(x => x.id !== id); save(); closeSheet(); render(); } };
}

/* time wheel picker (5-minute steps) */
const WH = 40, HRS = [...Array(12)].map((_, i) => String(i + 1)), MINS = [...Array(12)].map((_, i) => pad(i * 5)), APS = ['am', 'pm'];
function tpMarkup(id) {
  const col = (k, items) => `<div class="wheel" data-k="${k}">${items.map((x, i) => `<div class="wi" data-i="${i}">${x}</div>`).join('')}</div>`;
  return `<div class="tp" id="${id}"><div class="wsel"></div>${col('h', HRS)}<span class="colon">:</span>${col('m', MINS)}${col('ap', APS)}</div>`;
}
function setupTP(id, v, onChange) {
  const root = document.getElementById(id);
  let [h, m] = v.split(':').map(Number); m = Math.round(m / 5) * 5; if (m === 60) { m = 0; h = (h + 1) % 24; }
  const cur = { h: (h % 12 || 12) - 1, m: m / 5, ap: h >= 12 ? 1 : 0 };
  const emit = () => onChange(pad((cur.h + 1) % 12 + (cur.ap ? 12 : 0)) + ':' + pad(cur.m * 5));
  root.querySelectorAll('.wheel').forEach(w => { const k = w.dataset.k; w.scrollTop = cur[k] * WH; let tm;
    const mark = () => w.querySelectorAll('.wi').forEach((x, i) => x.classList.toggle('on', i === cur[k])); mark();
    w.addEventListener('scroll', () => { clearTimeout(tm); tm = setTimeout(() => { const i = Math.max(0, Math.min(w.children.length - 1, Math.round(w.scrollTop / WH))); if (i !== cur[k]) { cur[k] = i; mark(); emit(); } }, 90); });
    w.addEventListener('click', ev => { const it = ev.target.closest('.wi'); if (it) w.scrollTo({ top: Number(it.dataset.i) * WH, behavior: 'smooth' }); });
  });
}

function viewLog() {
  const list = S.entries.slice().sort((a, b) => b.date.localeCompare(a.date) || b.start.localeCompare(a.start));
  const byDay = {};
  for (const e of list) (byDay[e.date] = byDay[e.date] || []).push(e);
  const days = Object.keys(byDay).slice(0, 60);
  $('#view').innerHTML = `
    <div class="row between"><h2>Work log</h2><button class="btn gold sm" id="addE2">+ Add hours</button></div>
    ${days.length ? days.map(d => { const t = totals(byDay[d]); return `<h3>${fmtDate(d)} · ${fmtHrs(t.minutes)}</h3>${byDay[d].slice().reverse().map(entryCard).join('')}`; }).join('') : '<div class="empty">No work logged yet.</div>'}`;
  $('#addE2').onclick = () => entryForm();
  bindEntryCards();
}

/* ---------- secretary: Friday submission ---------- */
function statusTag(s) {
  return { submitted: '<span class="tag blue">Waiting for review</span>', approved: '<span class="tag green">Approved</span>', paid: '<span class="tag green">Paid</span>', returned: '<span class="tag red">Sent back</span>' }[s] || '';
}
function timesheetTable(entries, showSpent = true) {
  const list = entries.slice().sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  return `<table><thead><tr><th>Date</th><th>Time</th><th>Work</th><th class="n">Hours</th></tr></thead><tbody>
    ${list.map(e => `<tr><td>${fmtDate(e.date)}</td><td>${timeRange(e)}</td>
      <td><b>${esc(e.category)}</b>${e.taskTitle ? ` · ${esc(e.taskTitle)}` : ''}<br>${esc(e.description)}${showSpent && moneyLine(e.money) ? `<br>💰 ${moneyLine(e.money)}` : ''}</td>
      <td class="n">${(e.minutes / 60).toFixed(2)}</td></tr>`).join('')}</tbody></table>`;
}
function totalsBlock(t, rate) {
  return `<table style="margin-top:8px"><tbody>
    <tr><td>Hours worked</td><td class="n">${(t.minutes / 60).toFixed(2)} (${fmtHrs(t.minutes)})</td></tr>
    <tr><td>Pay at ${money(rate)} an hour</td><td class="n">${money(t.pay)}</td></tr>
    ${t.spent ? `<tr><td>Money spent to repay</td><td class="n">${money(t.spent)}</td></tr>` : ''}
    <tr><td><b>Total due</b></td><td class="n"><b>${money(t.total)}</b></td></tr></tbody></table>
    ${t.deposit || t.collected || t.fee ? `<table style="margin-top:8px"><tbody><tr><th colspan="2">Firm money handled (for your records, not pay)</th></tr>
      ${t.deposit ? `<tr><td>Deposited at the bank</td><td class="n">${money(t.deposit)}</td></tr>` : ''}
      ${t.collected ? `<tr><td>Cheques and payments collected</td><td class="n">${money(t.collected)}</td></tr>` : ''}
      ${t.fee ? `<tr><td>Fees and costs paid with firm money</td><td class="n">${money(t.fee)}</td></tr>` : ''}</tbody></table>` : ''}`;
}
function viewSubmit() {
  const pending = S.entries.filter(e => !e.submissionId).sort((a, b) => a.date.localeCompare(b.date));
  const t = totals(pending);
  const isFri = new Date().getDay() === 5;
  const subs = S.submissions.slice().sort((a, b) => b.created - a.created);
  $('#view').innerHTML = `
    <h2>Friday timesheet</h2>
    <div class="card">
      ${pending.length ? `
        <div class="small mute">Not yet submitted: ${fmtDate(pending[0].date)} to ${fmtDate(pending[pending.length - 1].date)}</div>
        <div class="stat" style="margin:10px 0"><div><b>${(t.minutes / 60).toFixed(2)}</b><span class="small mute">Hours</span></div>
          <div><b>${money(t.pay)}</b><span class="small mute">Pay</span></div><div><b>${money(t.spent)}</b><span class="small mute">To repay</span></div></div>
        <p class="small">${isFri ? 'It is Friday. ' : ''}Read through each entry below. Tap any entry in the <b>Log</b> tab to fix it before you submit.</p>
        ${timesheetTable(pending.map(withTaskTitle))}
        ${totalsBlock(t, S.settings.rate)}
        <label style="display:flex;gap:8px;align-items:flex-start;color:var(--ink);margin-top:14px"><input type="checkbox" id="conf" style="width:auto;margin-top:3px"> I confirm these hours and descriptions are true and correct.</label>
        <div class="btns"><button class="btn gold block" id="subBtn" disabled>Submit to ${esc(bossFirst())}</button></div>`
      : '<div class="empty">Nothing to submit. All your logged work has been sent.</div>'}
    </div>
    ${subs.length ? `<h3>Past timesheets</h3>${subs.map(s => `<div class="card" data-sub="${s.id}" style="cursor:pointer">
      <div class="row between"><b>${fmtDate(s.from, false)} to ${fmtDate(s.to, false)}</b>${statusTag(s.status)}</div>
      <div class="small mute">${(s.totals.minutes / 60).toFixed(2)} hours · ${money(s.totals.total)}</div>
      ${s.reply && s.reply.note ? `<div class="small" style="margin-top:4px">💬 ${esc(s.reply.note)}</div>` : ''}</div>`).join('')}` : ''}`;
  if (pending.length) {
    $('#conf').onchange = () => $('#subBtn').disabled = !$('#conf').checked;
    $('#subBtn').onclick = () => {
      const id = uid();
      const sub = { id, created: Date.now(), staffName: S.settings.staffName, rate: S.settings.rate, from: pending[0].date, to: pending[pending.length - 1].date,
        entries: pending.map(e => Object.assign({}, withTaskTitle(e), { submissionId: undefined })), totals: t, status: 'submitted' };
      for (const e of pending) e.submissionId = id;
      S.submissions.push(sub); save(); render('submit');
      toast(navigator.onLine ? `Sent to ${bossFirst()}` : `Saved. It will reach ${bossFirst()} when you are back online`, 3500);
    };
  }
  document.querySelectorAll('[data-sub]').forEach(c => c.onclick = () => staffSubSheet(c.dataset.sub));
}
function withTaskTitle(e) { const t = e.taskId && S.tasks.find(x => x.id === e.taskId); return Object.assign({}, e, { taskTitle: t ? t.title : '' }); }
function staffSubSheet(id) {
  const s = S.submissions.find(x => x.id === id);
  openSheet(`
    <h2>${fmtDate(s.from, false)} to ${fmtDate(s.to, false)}</h2>
    <p>${statusTag(s.status)}</p>
    ${s.reply && s.reply.note ? `<div class="card">💬 ${esc(bossFirst())}: ${esc(s.reply.note)}</div>` : ''}
    ${s.status === 'paid' ? `<p class="small">Paid ${money(s.reply.paidAmount)} on ${fmtDate(s.reply.paidOn)}${s.reply.method ? ' by ' + esc(s.reply.method) : ''}.</p>` : ''}
    ${s.status === 'returned' ? `<p class="small">These entries are back in your log. Fix them, then submit again from the Friday tab.</p>` : ''}
    ${timesheetTable(s.entries)}
    ${totalsBlock(s.totals, s.rate)}
    <div class="btns">
      <button class="btn ghost grow" onclick="closeSheet()">Close</button>
    </div>`);
}

/* ---------- employer: review ---------- */
function viewReview() {
  const subs = S.submissions.slice().sort((a, b) => b.created - a.created);
  const owing = subs.filter(s => s.status === 'submitted' || s.status === 'approved');
  const owed = owing.reduce((a, s) => a + s.totals.total, 0);
  const paidYear = subs.filter(s => s.status === 'paid' && (s.reply.paidOn || '').slice(0, 4) === String(new Date().getFullYear())).reduce((a, s) => a + (s.reply.paidAmount || 0), 0);
  $('#view').innerHTML = `
    <h2>Timesheets from ${esc(staffFirst())}</h2>
    <div class="card stat"><div><b>${subs.filter(s => s.status === 'submitted').length}</b><span class="small mute">To review</span></div>
      <div><b>${money(owed)}</b><span class="small mute">Not yet paid</span></div>
      <div><b>${money(paidYear)}</b><span class="small mute">Paid in ${new Date().getFullYear()}</span></div></div>
    ${subs.length ? subs.map(s => `<div class="card" data-rev="${s.id}" style="cursor:pointer">
      <div class="row between"><b>${fmtDate(s.from, false)} to ${fmtDate(s.to, false)}</b>${statusTag(s.status)}</div>
      <div class="small mute">${s.entries.length} entries · ${(s.totals.minutes / 60).toFixed(2)} hours · ${money(s.totals.total)}</div></div>`).join('')
      : `<div class="empty">No timesheets yet.<br>When ${esc(staffFirst())} submits on Friday, open her link and it appears here.</div>`}`;
  document.querySelectorAll('[data-rev]').forEach(c => c.onclick = () => openReview(c.dataset.rev));
}
function openReview(id) {
  const s = S.submissions.find(x => x.id === id); if (!s) return;
  const r = s.reply || {};
  const byCat = {};
  for (const e of s.entries) byCat[e.category] = (byCat[e.category] || 0) + e.minutes;
  openSheet(`
    <div class="print-only"><h2>Semper Fidelis Pacific Law &amp; Advisory Ltd</h2><p>Timesheet: ${esc(s.staffName)}</p></div>
    <h2>${esc(s.staffName)}: ${fmtDate(s.from, false)} to ${fmtDate(s.to, false)}</h2>
    <p>${statusTag(s.status)} <span class="small mute">Submitted ${fmtDate(todayISO(new Date(s.created)))}</span></p>
    <div class="small" style="margin-bottom:8px">${Object.entries(byCat).map(([c, m]) => `<span class="tag" style="margin:2px">${esc(c)} ${(m / 60).toFixed(2)}h</span>`).join(' ')}</div>
    ${timesheetTable(s.entries)}
    ${totalsBlock(s.totals, s.rate)}
    <div class="no-print">
      <label>Note to ${esc(staffFirst())} (optional)</label>
      <textarea id="rNote" placeholder="e.g. Thanks. Please add the receipt for the toner.">${esc(r.note || '')}</textarea>
      ${s.status === 'paid' ? `<p class="small">Paid ${money(r.paidAmount)} on ${fmtDate(r.paidOn)}${r.method ? ' by ' + esc(r.method) : ''}.</p>` : `
      <div class="grid3">
        <div><label>Amount paid</label><input type="number" step="0.01" id="rAmt" value="${s.totals.total.toFixed(2)}"></div>
        <div><label>Date paid</label><input type="date" id="rDate" value="${todayISO()}"></div>
        <div><label>How</label><select id="rHow"><option>Cash</option><option>Bank transfer</option><option>Mobile money</option></select></div>
      </div>`}
      <div class="btns">
        ${s.status === 'paid' ? '' : `<button class="btn green grow" id="rPaid">Approve and mark paid</button>`}
        ${s.status === 'submitted' ? `<button class="btn grow" id="rOk">Approve, pay later</button>` : ''}
        ${s.status === 'submitted' || s.status === 'approved' ? `<button class="btn red grow" id="rBack">Send back to fix</button>` : ''}
      </div>
      <div class="btns">
        <button class="btn ghost grow" id="rPrint">Print / PDF</button>
        <button class="btn ghost grow" onclick="closeSheet()">Close</button>
      </div>
    </div>`);
  const reply = status => {
    const note = $('#rNote').value.trim();
    s.status = status;
    s.reply = Object.assign({}, s.reply, { note, at: Date.now() });
    if (status === 'paid') Object.assign(s.reply, { paidAmount: parseFloat($('#rAmt').value) || 0, paidOn: $('#rDate').value, method: $('#rHow').value });
    if (status === 'returned') for (const e of S.entries) if (e.submissionId === s.id) e.submissionId = null;
    save(); closeSheet(); render('review');
    toast({ paid: 'Marked paid', approved: 'Approved', returned: `Sent back to ${staffFirst()}` }[status]);
  };
  if ($('#rPaid')) $('#rPaid').onclick = () => reply('paid');
  if ($('#rOk')) $('#rOk').onclick = () => reply('approved');
  if ($('#rBack')) $('#rBack').onclick = () => { if (!$('#rNote').value.trim()) return toast('Write a note saying what to fix'); reply('returned'); };
  $('#rPrint').onclick = () => window.print();
}
/* ---------- more ---------- */
function viewMore() {
  const waiting = pendingKeys().length;
  $('#view').innerHTML = `
    <h2>More</h2>
    <div class="card">
      <b>${esc(S.me.name)}</b> <span class="tag">${isBoss() ? 'Employer' : 'Secretary'}</span>
      <div class="small mute">${esc(S.me.email)}</div>
      <div class="small" style="margin-top:8px">${!navigator.onLine ? 'Offline. ' : ''}${waiting ? `${waiting} change${waiting > 1 ? 's' : ''} waiting to sync.` : 'Everything is synced.'}${SYNC.state === 'error' ? ' Last sync failed: ' + esc(SYNC.err) : ''}</div>
      <div class="btns"><button class="btn ghost grow" id="mSync">Sync now</button><button class="btn ghost grow" id="mOut">Sign out</button></div>
    </div>
    <div class="card">
      <b>Pay rate</b>
      <label for="mRate">Hourly rate (T$)</label><input type="number" step="0.5" min="1" id="mRate" value="${esc(S.settings.rate)}" ${isBoss() ? '' : 'disabled'}>
      ${isBoss() ? '<div class="btns"><button class="btn block" id="mSave">Save rate</button></div><p class="small mute">Applies to timesheets she submits from now on.</p>' : `<p class="small mute">Set by ${esc(bossFirst())}.</p>`}
    </div>
    <div class="card">
      <b>Copies for your records</b>
      <p class="small mute">Everything is kept in the office database and on this phone. You can also save a copy.</p>
      <div class="btns"><button class="btn ghost grow" id="mExp">Save a copy (JSON)</button><button class="btn ghost grow" id="mCsv">Work log (CSV)</button></div>
    </div>
    <div class="card">
      <b>Install</b>
      <p class="small mute" style="margin-bottom:0">${isIOS() ? 'In Safari, tap Share, then Add to Home Screen.' : 'In Chrome, tap ⋮, then Add to Home screen or Install app.'} After that it opens like an app and works with no internet.</p>
    </div>
    <p class="small mute" style="text-align:center">Briefcase · Semper Fidelis Pacific</p>`;
  $('#mSync').onclick = () => { if (!navigator.onLine) return toast('No internet connection'); syncNow().then(() => render('more')); };
  $('#mOut').onclick = signOut;
  if (isBoss()) $('#mSave').onclick = () => {
    const r = parseFloat($('#mRate').value); if (!(r > 0)) return toast('Enter a rate above zero');
    S.settings.rate = r; save(); render('more'); toast('Rate saved');
  };
  const dl = (blob, name) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
  $('#mExp').onclick = () => dl(new Blob([JSON.stringify({ tasks: S.tasks, entries: S.entries, submissions: S.submissions, settings: S.settings }, null, 1)], { type: 'application/json' }), `briefcase-copy-${todayISO()}.json`);
  $('#mCsv').onclick = () => {
    const rows = [['Date', 'Start', 'Finish', 'Hours', 'Type', 'Task', 'Description', 'Money', 'Amount (T$)', 'Who / where', 'Reference', 'Submitted']];
    for (const e of S.entries.slice().sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start))) {
      const w = withTaskTitle(e); rows.push([e.date, e.start, e.end, (e.minutes / 60).toFixed(2), e.category, w.taskTitle, e.description, e.money ? MONEY[e.money.kind][1] : '', e.money ? e.money.amount : '', e.money ? e.money.party || '' : '', e.money ? e.money.ref || '' : '', e.submissionId ? 'Yes' : 'No']);
    }
    dl(new Blob([rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n')], { type: 'text/csv' }), `briefcase-log-${todayISO()}.csv`);
  };
}

const VIEWS = { today: viewToday, tasks: viewTasks, log: viewLog, submit: viewSubmit, review: viewReview, more: viewMore };

/* ---------- start ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render(); showSync();
if (sb) {
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') setTimeout(newPasswordSheet, 300);
    else if (event === 'SIGNED_IN' && session && !S.me) setTimeout(() => startSession(session), 0);
  });
  sb.auth.getSession().then(({ data }) => {
    if (data.session) { if (S.me) { listenLive(); syncNow(); } else startSession(data.session); }
    else if (S.me && navigator.onLine) { S.me = null; S.role = null; save(); render(); }
  });
}
