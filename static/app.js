// TalkNest frontend — vanilla JS SPA with hash routing.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');
const state = { me: null, meta: null, ws: null, room: null, pendingCall: null, skew: 0 };

// ---------- helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// ---------- worldwide: language & currency ----------
// Markets: India (INR) and the United States (USD). English only for launch.
// Every amount from the server is in minor units (paise / cents) of the VIEWER's own currency,
// so the browser never converts money itself — it only formats it.
const LS = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
const MY_TZ_ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const REGION = ['Asia/Kolkata', 'Asia/Calcutta'].includes(MY_TZ_) || (navigator.languages || []).some(l => /-IN$/i.test(l)) ? 'IN' : 'US';
const COUNTRIES = ['IN', 'US'];
const COUNTRY_NAMES = { IN: 'India', US: 'United States' };
state.lang = 'en';
state.cur = LS.get('tn_cur') || (REGION === 'IN' ? 'INR' : 'USD');
function t(key, vars = {}) {
  let s = I18N.en[key] ?? key;
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
  return s;
}
const locTag = () => (state.cur === 'INR' ? 'en-IN' : 'en-US');
const mcfg = (cur = state.cur) => state.meta.currencies[cur];
function money(minor, cur = state.cur) {
  const dec = cur === 'INR' && minor % 100 === 0 ? 0 : 2;
  try { return new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency: cur, minimumFractionDigits: dec, maximumFractionDigits: dec }).format(minor / 100); }
  catch { return `${cur} ${(minor / 100).toFixed(dec)}`; }
}
// A provider price: exact in their own market, "≈" when converted from the other market.
const priceTxt = (p, m) => (p.currency !== p.price_currency ? '≈ ' : '') + money(p.prices[m], p.price_currency);
const flag = cc => cc && cc.length === 2 ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 127397 + c.charCodeAt(0))) : '';
const countryName = cc => COUNTRY_NAMES[cc] || cc;
function applyLocale() {
  document.documentElement.lang = 'en';
  for (const m of ['chat', 'voice', 'video']) MODES[m][1] = t('mode.' + m);
  $$('[data-i18n]').forEach(el => { el.innerHTML = t(el.dataset.i18n); });
  const g = $('#globe'); if (g) g.innerHTML = `${flag(state.cur === 'INR' ? 'IN' : 'US')} <span>${state.cur === 'INR' ? '₹ INR' : '$ USD'}</span>`;
}
async function syncPrefs() {
  // A logged-in user's wallet currency always wins.
  if (state.me && state.me.currency !== state.cur) { state.cur = state.me.currency; applyLocale(); renderNav(); }
}
function settingsModal() {
  const locked = state.me && state.me.role !== 'admin';
  modal(`<div class="row between" style="text-align:left"><h3 style="margin:0">Region &amp; currency</h3><button class="btn" id="sclose">✕</button></div>
    <div class="regions">${[['IN', 'INR', 'India', 'Prices in ₹ · UPI & cards'], ['US', 'USD', 'United States', 'Prices in $ · cards']].map(([cc, cur, name, sub]) =>
      `<button class="region ${state.cur === cur ? 'on' : ''}" data-cur="${cur}"><span class="flagbig">${flag(cc)}</span><b>${name}</b><span class="muted small">${sub}</span></button>`).join('')}</div>
    ${locked ? `<p class="muted small" style="text-align:left">Your wallet is in <b>${state.me.currency}</b>. It can only be changed before your first recharge or session.</p>` : ''}`);
  $('#sclose').onclick = closeModal;
  $$('.region').forEach(b => b.onclick = guard(async () => {
    const cur = b.dataset.cur;
    if (locked && cur !== state.me.currency) state.me = await api('/api/me/prefs', { method: 'PUT', body: { currency: cur } });
    state.cur = cur; LS.set('tn_cur', cur);
    closeModal(); applyLocale(); renderNav(); router();
  }));
}
const initials = n => n.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const when = ts => new Date(ts * 1000).toLocaleString(locTag(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const timeOnly = ts => new Date(ts * 1000).toLocaleTimeString(locTag(), { hour: '2-digit', minute: '2-digit' });
const serverNow = () => Date.now() / 1000 + state.skew;
const dur = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const MODES = { chat: ['💬', 'Chat'], voice: ['📞', 'Voice call'], video: ['🎥', 'Video call'] };
const MY_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const STATUS = {
  pending: 'Ringing', connecting: 'Connecting', active: 'Live now', booked: 'Upcoming', completed: 'Completed', ended: 'Ended',
  cancelled: 'Cancelled', declined: 'Declined', missed: 'Missed', provider_no_show: 'Provider no-show', client_no_show: 'Client no-show',
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    let msg = data?.detail || 'Something went wrong', needed = 0;
    if (Array.isArray(msg)) msg = msg.map(d => `${d.loc?.at(-1)}: ${d.msg}`).join('; ');
    else if (typeof msg === 'object') { needed = msg.needed_cents || 0; msg = msg.msg; }
    const err = new Error(msg); err.status = res.status; err.needed = needed;
    throw err;
  }
  return data;
}

function toast(msg, err = false) {
  const d = document.createElement('div');
  d.textContent = msg; if (err) d.className = 'err';
  $('#toast').append(d); setTimeout(() => d.remove(), 4500);
}
const guard = fn => async (...a) => {
  try { await fn(...a); } catch (e) {
    // Not enough wallet balance → open the recharge sheet instead of a dead-end error.
    if (e.status === 402 && state.me?.role === 'client') rechargeModal({ needed: e.needed, reason: e.message });
    else toast(e.message, true);
  }
};
// Like guard, but after a successful recharge it retries the action automatically.
const withRecharge = fn => async function retry(...a) {
  try { await fn(...a); } catch (e) {
    if (e.status === 402 && state.me?.role === 'client') rechargeModal({ needed: e.needed, reason: e.message, onDone: () => retry(...a) });
    else toast(e.message, true);
  }
};

// ---------- wallet / recharge ----------
function bonusFor(amount) {
  // amount in minor units of the wallet currency (mirrors the server rule)
  const m = state.meta, c = mcfg(), pack = c.packs.find(p => p.amount === amount);
  let b = pack ? Math.round(amount * pack.bonus_pct / 100) : 0;
  if (state.me?.first_recharge) b = Math.max(b, Math.min(Math.round(amount * m.first_bonus_pct / 100), c.first_bonus_cap));
  return b;
}
const taxFor = amount => (mcfg().tax ? Math.round(amount * mcfg().tax[1] / 100) : 0);
function rechargePanel(el, { needed = 0, onDone } = {}) {
  const m = state.meta, c = mcfg(), packs = c.packs;
  const rec = needed ? (packs.find(p => p.amount + bonusFor(p.amount) >= needed) || packs.at(-1)) : packs.find(p => p.label === 'Popular');
  const lbl = l => ({ Popular: t('w.popular'), 'Best value': t('w.best') }[l] || l);
  let amount = rec.amount;
  el.innerHTML = `
    ${state.me.first_recharge ? `<div class="firstoffer">${t('w.first', { n: m.first_bonus_pct, x: money(c.first_bonus_cap) })}</div>` : ''}
    <div class="packs">${packs.map(p => { const b = bonusFor(p.amount); return `<button class="pack ${p === rec ? 'on' : ''}" data-amt="${p.amount}">
      ${p === rec && needed ? `<span class="lbl rec">${t('w.rec')}</span>` : p.label ? `<span class="lbl">${lbl(p.label)}</span>` : ''}
      <b>${money(p.amount)}</b><span class="get">${b ? t('w.extra', { x: money(b) }) : t('w.noBonus')}</span></button>`; }).join('')}</div>
    <div class="custom"><span>${t('w.custom')}</span><div class="amt"><i>${state.cur === 'INR' ? '₹' : '$'}</i><input type="number" id="camt" min="${c.min_recharge / 100}" max="${c.max_recharge / 100}" step="1" placeholder="${c.min_recharge / 100}–${(c.max_recharge / 100).toLocaleString(locTag())}"></div></div>
    <div class="paysum"><div><span class="muted small">${t('w.youPay')}</span><b id="ypay"></b><span class="muted small" id="ytax"></span></div><div class="arrow">→</div><div><span class="muted small">${t('w.walletGets')}</span><b id="yget" class="good"></b><span class="muted small" id="ybonus"></span></div></div>
    <button class="btn accent block lg" id="paybtn"></button>
    <p class="muted small" style="text-align:center;margin:0">${t('w.demo')}${state.cur === 'INR' ? ' In India you’d pay with UPI, cards or netbanking.' : ''}</p>`;
  const draw = () => {
    const b = bonusFor(amount), tax = taxFor(amount);
    $('#ypay', el).textContent = money(amount + tax);
    $('#ytax', el).textContent = tax ? `incl. ${money(tax)} ${c.tax[0]} (${c.tax[1]}%)` : '';
    $('#yget', el).textContent = money(amount + b);
    $('#ybonus', el).textContent = b ? `${money(amount)} + ${money(b)} bonus` : '';
    $('#paybtn', el).textContent = t('w.pay', { x: money(amount + tax) });
    $$('.pack', el).forEach(x => x.classList.toggle('on', +x.dataset.amt === amount));
  };
  $$('.pack', el).forEach(x => x.onclick = () => { amount = +x.dataset.amt; $('#camt', el).value = ''; draw(); });
  $('#camt', el).oninput = e => { const v = Math.round(+e.target.value) * 100; if (v >= c.min_recharge && v <= c.max_recharge) { amount = v; draw(); } };
  $('#paybtn', el).onclick = guard(async () => {
    $('#paybtn', el).disabled = true;
    try {
      const r = await api('/api/wallet/topup', { body: { amount: amount / 100 } });
      state.me = r; renderNav();
      toast(t('w.added', { x: money(r.credited_cents) }));
      onDone?.();
    } finally { $('#paybtn', el) && ($('#paybtn', el).disabled = false); }
  });
  draw();
}
function rechargeModal({ needed = 0, reason = '', onDone } = {}) {
  const mEl = modal(`<div class="row between" style="text-align:left"><div><h3 style="margin:0">${t('w.rechargeWallet')}</h3><span class="muted small">${t('w.balance')}: <b>${money(state.me.balance_cents)}</b></span></div><button class="btn" id="rclose" aria-label="Close">✕</button></div>
    ${reason ? `<div class="notice small" style="text-align:left">${esc(reason)}</div>` : ''}<div id="rpanel" class="stack"></div>`);
  mEl.classList.add('wide');
  $('#rclose').onclick = closeModal;
  rechargePanel($('#rpanel'), { needed, onDone: () => { closeModal(); onDone?.(); } });
}

// Illustrated portrait generated from a name: deterministic, no external images needed.
function hashStr(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function portrait(name, hue = 20, opts = {}) {
  const h = hashStr(name);
  const skin = ['#f6d5bd', '#eebf9c', '#d9a07a', '#b97a52', '#8d5a3b', '#f2c9a8', '#6e4530'][h % 7];
  const hair = ['#2a1c15', '#4a2f1f', '#7d4b26', '#c3843b', '#151515', '#6b2f22', '#a0522d', '#3b3b4f'][(h >>> 3) % 8];
  const style = (h >>> 6) % 5, glasses = (h >>> 9) % 5 === 0;
  const bg1 = `hsl(${(hue + 25) % 360} 85% 86%)`, bg2 = `hsl(${hue} 80% 74%)`, shirt = `hsl(${hue} 55% 46%)`;
  const id = 'g' + h.toString(36) + (opts.wide ? 'w' : '');
  const vb = opts.wide ? '-50 -10 200 120' : '0 0 100 100';
  const back = { 1: `<path d="M29 46 C26 22 40 15 50 15 C62 15 75 23 71 48 L74 82 C64 76 36 76 26 82Z" fill="${hair}"/>`,
    4: `<path d="M30 46 C28 26 40 18 50 18 C61 18 72 26 70 46 L70 64 C62 62 38 62 30 64Z" fill="${hair}"/>` }[style] || '';
  const front = [
    `<path d="M33 43 C30 25 42 19 52 20 C64 21 71 30 67 43 C63 34 55 30 46 31 C40 32 35 37 33 43Z" fill="${hair}"/>`,
    `<path d="M33 41 C34 25 46 21 54 22 C63 23 69 31 67 42 C60 32 46 30 33 41Z" fill="${hair}"/>`,
    `<circle cx="50" cy="17" r="8.5" fill="${hair}"/><path d="M33 42 C31 26 42 21 51 21 C62 21 70 29 67 42 C62 33 54 29 46 30 C40 31 35 36 33 42Z" fill="${hair}"/>`,
    [[36, 33], [42, 26], [50, 23], [58, 26], [64, 33], [33, 40], [67, 40]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="7.5" fill="${hair}"/>`).join(''),
    `<path d="M32 44 C30 27 41 20 50 20 C60 20 70 26 68 44 C66 36 60 31 50 32 C42 32 36 36 32 44Z" fill="${hair}"/>`,
  ][style];
  const specs = glasses ? `<g fill="none" stroke="#2a2233" stroke-width="1.4"><circle cx="43.5" cy="45" r="4.6"/><circle cx="56.5" cy="45" r="4.6"/><path d="M48 45h4"/></g>` : '';
  return `<svg viewBox="${vb}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg1}"/><stop offset="1" stop-color="${bg2}"/></linearGradient></defs>
    <rect x="-60" y="-20" width="220" height="140" fill="url(#${id})"/>
    ${opts.wide ? `<circle cx="-18" cy="18" r="26" fill="#fff" opacity=".22"/><circle cx="124" cy="82" r="34" fill="#fff" opacity=".18"/><circle cx="118" cy="10" r="8" fill="#fff" opacity=".35"/>` : `<circle cx="82" cy="18" r="16" fill="#fff" opacity=".2"/>`}
    ${back}
    <path d="M14 104 C14 80 31 71 50 71 C69 71 86 80 86 104Z" fill="${shirt}"/>
    <path d="M42 71 C44 77 56 77 58 71" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="2"/>
    <rect x="43.5" y="56" width="13" height="17" rx="6" fill="${skin}" style="filter:brightness(.93)"/>
    <ellipse cx="50" cy="44" rx="17" ry="19" fill="${skin}"/>
    <ellipse cx="33.5" cy="46" rx="2.6" ry="4" fill="${skin}"/><ellipse cx="66.5" cy="46" rx="2.6" ry="4" fill="${skin}"/>
    ${front}
    <circle cx="43.5" cy="45.5" r="1.7" fill="#2a1d18"/><circle cx="56.5" cy="45.5" r="1.7" fill="#2a1d18"/>
    <path d="M40.5 40.5 q3-1.6 6 0 M53.5 40.5 q3-1.6 6 0" stroke="${hair}" stroke-width="1.3" fill="none" stroke-linecap="round"/>
    <circle cx="40" cy="51" r="2.8" fill="#ff8b7b" opacity=".35"/><circle cx="60" cy="51" r="2.8" fill="#ff8b7b" opacity=".35"/>
    <path d="M45 53.5 Q50 57.5 55 53.5" stroke="#8a3b2f" stroke-width="1.6" fill="none" stroke-linecap="round"/>
    ${specs}</svg>`;
}
const faceHtml = (name, hue, photo, wide) => photo ? `<img src="${esc(photo)}" alt="${esc(name)}" loading="lazy">` : portrait(name, hue, { wide });
function avatar(name, hue, size = 56, dot = null, photo = '') {
  const d = dot ? `<span class="dot ${dot}"></span>` : '';
  return `<div class="avatar" style="width:${size}px;height:${size}px"><div class="face">${faceHtml(name, hue, photo)}</div>${d}</div>`;
}
const CAT_STYLE = {
  'Therapy & Wellness': ['🌿', '#cdeedd'], 'Friendly Conversation': ['☕', '#ffe0cf'], 'Career Coaching': ['🚀', '#dcd6ff'],
  'Language Practice': ['🗣️', '#fff0b8'], 'Tech Help': ['💻', '#cfe6ff'], 'Fitness & Nutrition': ['🥑', '#d7f5c8'],
  'Astrology & Tarot': ['🔮', '#f3d6ff'], 'Study Help': ['📚', '#ffd6de'],
};
function observeReveal() {
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: .12 });
  $$('.reveal:not(.in)').forEach(el => io.observe(el));
}
const statusOf = p => p.busy ? ['busy', t('card.busy')] : p.online ? ['on', t('card.online')] : ['off', t('card.offline')];
const ratingHtml = p => p.rating ? `<span class="stars">★ ${p.rating}</span> <span class="muted small">(${p.review_count})</span>` : `<span class="muted small">${t('card.new')}</span>`;
const reliabilityHtml = p => p.reliability == null ? '' : `<span class="badge ${p.reliability >= 90 ? 'good' : p.reliability >= 70 ? 'warn' : 'bad'}" title="Share of booked sessions this provider showed up for">✔ Shows up ${p.reliability}%</span>`;

function modal(html) {
  $('#modal-root').innerHTML = `<div class="modal-bg"><div class="card modal stack">${html}</div></div>`;
  return $('#modal-root .modal');
}
const closeModal = () => { $('#modal-root').innerHTML = ''; };
const confirmModal = (title, body, okLabel = 'Confirm', danger = false) => new Promise(res => {
  modal(`<h3>${title}</h3><div class="muted" style="text-align:left">${body}</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="cn">Back</button><button class="btn ${danger ? 'danger' : 'primary'}" id="ok">${okLabel}</button></div>`);
  $('#cn').onclick = () => { closeModal(); res(false); };
  $('#ok').onclick = () => { closeModal(); res(true); };
});

// ---------- nav ----------
function renderNav() {
  const me = state.me, r = location.hash || '#/';
  const link = (h, t) => `<a href="${h}" class="${(h === '#/' ? r === '#/' || r === '#' : r.startsWith(h)) ? 'active' : ''}">${t}</a>`;
  if (!me) {
    $('#nav').innerHTML = link('#/', t('nav.browse')) + link('#/how', t('nav.how')) + link('#/login', t('nav.login'))
      + `<a href="#/signup?provider" class="btn">${t('nav.become')}</a><a href="#/signup" class="btn accent">${t('nav.join')}</a>`;
    return;
  }
  const bell = `<a href="#/sessions" class="bell" title="Notifications">🔔${me.unread ? `<span class="count">${me.unread}</span>` : ''}</a>`;
  $('#nav').innerHTML = link('#/', t('nav.browse'))
    + (me.role === 'provider' ? link('#/dashboard', t('nav.dashboard')) : '')
    + (me.role === 'admin' ? link('#/admin', t('nav.admin')) : link('#/sessions', t('nav.sessions')) + link('#/wallet', t('nav.wallet')))
    + (me.role !== 'admin' ? `<a href="#/wallet" class="pill walletpill" id="wpill" title="${me.role === 'client' ? 'Recharge wallet' : 'Wallet'}">👛 ${money(me.balance_cents)}${me.role === 'client' ? '<span class="plus">+</span>' : ''}</a>` : '') + bell
    + `<a href="#" id="logout">${t('nav.logout')}</a>`;
  if (me.role === 'client') $('#wpill').onclick = e => { e.preventDefault(); rechargeModal(); };
  $('#logout').onclick = guard(async e => { e.preventDefault(); await api('/api/logout', { method: 'POST' }); state.me = null; state.ws?.close(); location.hash = '#/'; });
}
async function refreshMe() { state.me = await api('/api/me'); renderNav(); }

// ---------- websocket ----------
function connectWS() {
  if (!state.me || state.ws) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  ws.onmessage = e => onWS(JSON.parse(e.data));
  ws.onopen = () => { state.wsFails = 0; if (state.room) joinRoomMsg(); };
  ws.onclose = async () => {
    state.ws = null;
    state.wsFails = (state.wsFails || 0) + 1;
    // Session expired or server restarted with a new DB → re-check login before retrying, with backoff.
    try { await refreshMe(); } catch { /* server down: keep retrying */ }
    if (state.me) setTimeout(connectWS, Math.min(30000, 1500 * 2 ** Math.min(state.wsFails, 5)));
  };
}
const wsSend = m => state.ws?.readyState === 1 && state.ws.send(JSON.stringify(m));

function onWS(m) {
  if (m.type === 'incoming') return showIncoming(m.call);
  if (m.type === 'call_update') return onCallUpdate(m.call);
  if (m.type === 'notify') { toast(m.notification.body); if (state.me) { state.me.unread++; renderNav(); } return; }
  if (m.type === 'billing') {
    if (state.me) { state.me.balance_cents = m.balance_cents; renderNav(); }
    if (state.room?.call.id === m.call.id) { state.room.call = m.call; state.room.minutesLeft = m.minutes_left; updateMeter(); updateLowBalance(); }
    return;
  }
  if (state.room && m.type === 'chat' && m.message.call_id === state.room.call.id) return addMsg(m.message);
  if (state.room && m.type === 'rtc' && m.call_id === state.room.call.id) return handleSignal(m.data);
}

function showIncoming(call) {
  if (call.status !== 'pending') return;
  state.pendingCall = call;
  const [icon, label] = MODES[call.mode];
  modal(`<div class="row" style="justify-content:center">${avatar(call.client_name, 200, 72)}</div>
    <h2>${icon} Incoming ${label.toLowerCase()}</h2>
    <p class="muted"><b>${esc(call.client_name)}</b> wants a ${call.mode} session. Your rate is ${money(call.my_rate)}/min — you earn ${money(Math.round(call.my_rate * (1 - state.meta.commission)))}/min. Billing starts once you're both in the room.</p>
    <div class="row" style="justify-content:center"><button class="btn danger" id="decline">Decline</button><button class="btn good lg" id="accept">Accept</button></div>`);
  $('.modal .avatar').classList.add('ring');
  $('#accept').onclick = guard(async () => { await api(`/api/calls/${call.id}/accept`, { method: 'POST' }); closeModal(); location.hash = `#/room/${call.id}`; });
  $('#decline').onclick = guard(async () => { await api(`/api/calls/${call.id}/decline`, { method: 'POST' }); closeModal(); });
}

function onCallUpdate(call) {
  if (state.pendingCall?.id === call.id && call.status !== 'pending') {
    state.pendingCall = null; closeModal();
    if (['declined', 'missed'].includes(call.status) && call.you_are === 'client') toast(call.end_reason, true);
  }
  if (call.kind === 'instant' && call.you_are === 'client' && ['connecting', 'active'].includes(call.status) && !location.hash.startsWith(`#/room/${call.id}`)) {
    location.hash = `#/room/${call.id}`; return;
  }
  if (state.room?.call.id === call.id) { state.room.call = { ...state.room.call, ...call }; applyRoomState(); }
}

// ---------- router ----------
const routes = [
  [/^#\/?$/, home], [/^#\/p\/(\d+)$/, profile], [/^#\/login$/, login], [/^#\/signup(?:\?provider)?$/, signup],
  [/^#\/wallet$/, wallet], [/^#\/dashboard$/, dashboard], [/^#\/sessions$/, sessions], [/^#\/admin$/, admin],
  [/^#\/room\/(\d+)$/, room], [/^#\/guidelines$/, guidelines], [/^#\/how$/, how],
];
async function router() {
  if (state.room && !location.hash.startsWith(`#/room/${state.room.call.id}`)) leaveRoom();
  closeModal();
  renderNav();
  const h = location.hash || '#/';
  for (const [re, fn] of routes) {
    const m = h.match(re);
    if (m) { view.innerHTML = ''; $('#nav').classList.remove('open'); view.style.animation = 'none'; view.offsetHeight; view.style.animation = ''; try { await fn(...m.slice(1)); observeReveal(); } catch (e) { if (e.message !== 'redirect') view.innerHTML = `<div class="empty">${esc(e.message)}</div>`; } window.scrollTo(0, 0); return; }
  }
  view.innerHTML = '<div class="empty">Page not found</div>';
}
const needLogin = () => { if (!state.me) { location.hash = '#/login'; throw new Error('redirect'); } };

// ---------- pages ----------
async function home() {
  const params = { category: '', search: '', online: false };
  const ctaProvider = !state.me || state.me.role === 'client';
  const m = state.meta;
  view.innerHTML = `
    <section class="hero">
      <div>
        <span class="eyebrow">${t('hero.eyebrow')}</span>
        <h1>${t('hero.h1a')}<em>${t('hero.h1em')}</em>${t('hero.h1b')}</h1>
        <p class="lede">${t('hero.lede')}</p>
        <form class="searchbar" id="sf"><input id="q" placeholder="${esc(t('hero.search'))}"><button class="btn primary">${t('hero.searchBtn')}</button></form>
        <div class="quick">${[['q.vent', 'listen'], ['q.interview', 'interview'], ['q.french', 'French'], ['q.code', 'debug']].map(([k, q]) => `<button data-q="${q}">${esc(t(k))}</button>`).join('')}</div>
        <div class="hero-proof"><div><i>🔒</i>${t('hero.p1')}</div><div><i>↩️</i>${t('hero.p2')}</div><div><i>⏱️</i>${t('hero.p3')}</div></div>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="blob a"></div><div class="blob b"></div><div class="blob c"></div>
        <div class="fcard video"><div class="screen">${portrait('Amara Okafor', 18, { wide: true })}
          <div class="live"><span class="live-dot"></span>Live · 12:48</div>
          <div class="me">${portrait('Jonas Weber', 215)}</div>
          <div class="ctl"><span>🎙️</span><span>📷</span><span class="end">✕</span></div></div>
          <div class="who"><b>Video session</b><span class="muted small">${money(state.cur === 'INR' ? 3000 : 300)}/min</span></div></div>
        <div class="fcard chat"><div class="small muted" style="font-weight:600">💬 Chat</div>
          <div class="bub l" style="animation-delay:.6s">Rough day at work 😮‍💨</div>
          <div class="bub r" style="animation-delay:1.6s">I'm here. Tell me everything.</div>
          <div class="bub l" style="animation-delay:2.6s">Thank you, honestly 🙏</div>
          <div class="typing"><i></i><i></i><i></i></div></div>
        <div class="fcard voice">${avatar('Leo Marchetti', 160, 46)}<div style="flex:1"><b class="small">Voice call</b><div class="wave">${Array.from({ length: 16 }, (_, i) => `<i style="animation-delay:${(i * 0.09).toFixed(2)}s"></i>`).join('')}</div></div></div>
        <div class="fcard refund"><span class="ic">✅</span><div class="small"><b>Didn't show up?</b><br><span class="muted">Full refund, automatically.</span></div></div>
        <div class="fcard rating"><span class="stars">★★★★★</span></div>
      </div>
    </section>

    <section class="section reveal">
      <div class="section-head"><div><span class="eyebrow">${t('cats.eyebrow')}</span><h2 style="margin-top:12px">${t('cats.title')}</h2></div></div>
      <div class="cats" id="cats">${m.categories.map((c, i) => { const [e, bg] = CAT_STYLE[c] || ['💬', '#eee']; return `<button class="cat reveal" style="background:${bg};--d:${i * 0.05}s" data-c="${esc(c)}"><span class="emo">${e}</span><b>${esc(t('cat.' + c))}</b></button>`; }).join('')}</div>
    </section>

    <section class="section" id="people">
      <div class="section-head reveal"><div><span class="eyebrow">${t('people.eyebrow')}</span><h2 style="margin-top:12px" id="peopleTitle">${t('people.title')}</h2></div>
        <div class="filters"><button class="chip" id="clearCat" style="display:none">✕ <span></span></button>
          <select id="langf" class="chip langsel" aria-label="${t('people.speaks')}"><option value="">🗣️ ${t('people.anyLang')}</option></select>
          <label class="switch"><input type="checkbox" id="onl"><span></span> ${t('people.online')}</label></div></div>
      <div class="grid" id="list">${'<div class="skeleton"></div>'.repeat(3)}</div>
    </section>

    <section class="section reveal">
      <div class="section-head"><div><span class="eyebrow">${t('how.eyebrow')}</span><h2 style="margin-top:12px">${t('how.title')}</h2></div><a href="#/how" class="btn">${t('how.more')}</a></div>
      <div class="steps">
        <div class="step reveal"><h3>${t('how.s1t')}</h3><p class="muted">${t('how.s1d')}</p></div>
        <div class="step reveal" style="--d:.1s"><h3>${t('how.s2t')}</h3><p class="muted">${t('how.s2d')}</p></div>
        <div class="step reveal" style="--d:.2s"><h3>${t('how.s3t')}</h3><p class="muted">${t('how.s3d')}</p></div>
      </div>
    </section>

    <section class="section band reveal">
      <span class="eyebrow" style="background:rgba(255,255,255,.1);color:#ffb7a5">${t('protect.eyebrow')}</span>
      <h2 style="margin-top:14px">${t('protect.title')}</h2>
      <p class="muted" style="max-width:620px">${t('protect.lede')}</p>
      <div class="protect">
        <div class="reveal"><i>⏱️</i><b>${t('protect.1t')}</b><span>${t('protect.1d', { n: m.no_show_grace_min })}</span></div>
        <div class="reveal" style="--d:.08s"><i>⌛</i><b>${t('protect.2t')}</b><span>${t('protect.2d')}</span></div>
        <div class="reveal" style="--d:.16s"><i>✂️</i><b>${t('protect.3t')}</b><span>${t('protect.3d')}</span></div>
        <div class="reveal" style="--d:.24s"><i>🛟</i><b>${t('protect.4t', { n: m.dispute_window_hours })}</b><span>${t('protect.4d', { n: m.dispute_window_hours })}</span></div>
      </div>
    </section>

    ${ctaProvider ? `<section class="section cta reveal">
      <div><span class="eyebrow" style="background:var(--surface)">${t('cta.eyebrow')}</span>
        <h2 style="margin-top:14px">${t('cta.title')}</h2>
        <p class="muted">${t('cta.lede', { n: 100 - m.commission * 100 })} One-time ${money(mcfg().listing_fee)} listing fee.</p>
        <button class="btn primary lg" id="becomeP">${t('cta.btn')}</button></div>
      <div class="earn"><div class="row between"><b>Example week</b><span class="badge good">✔ Shows up 100%</span></div>
        ${(() => { const r = state.cur === 'INR' ? 2000 : 100; return `<div class="big">${money(Math.round(8 * 60 * r * (1 - m.commission)))}</div><div class="muted small">8 hours at ${money(r)}/min, after fees</div>`; })()}
        <div class="bars">${[40, 65, 30, 80, 55, 95, 70].map((v, i) => `<i style="height:${v}%;animation-delay:${i * 0.08}s"></i>`).join('')}</div>
        <div class="row between small muted" style="margin-top:6px"><span>Mon</span><span>Sun</span></div></div>
    </section>` : ''}`;

  const setCat = c => {
    params.category = c;
    $$('.cat').forEach(b => b.classList.toggle('on', b.dataset.c === c));
    $('#clearCat').style.display = c ? '' : 'none'; $('#clearCat span').textContent = c ? t('cat.' + c) : '';
    $('#peopleTitle').textContent = c ? t('cat.' + c) : t('people.title');
    load(); $('#people').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('#cats').onclick = e => { const b = e.target.closest('.cat'); if (b) setCat(params.category === b.dataset.c ? '' : b.dataset.c); };
  $('#clearCat').onclick = () => setCat('');
  $('#sf').onsubmit = e => { e.preventDefault(); params.search = $('#q').value.trim(); load(); $('#people').scrollIntoView({ behavior: 'smooth' }); };
  $$('.quick button').forEach(b => b.onclick = () => { $('#q').value = b.dataset.q; $('#sf').requestSubmit(); });
  $('#onl').onchange = e => { params.online = e.target.checked; load(); };
  $('#langf').onchange = e => { params.language = e.target.value; load(); };
  api('/api/languages-spoken').then(ls => { $('#langf') && ($('#langf').innerHTML += ls.map(l => `<option value="${esc(l)}">${esc(l)}</option>`).join('')); }).catch(() => {});
  $('#becomeP') && ($('#becomeP').onclick = becomeProvider);
  async function load() {
    const qs = new URLSearchParams({ category: params.category, search: params.search, online: params.online, language: params.language || '', currency: state.cur });
    const list = await api('/api/providers?' + qs);
    $('#list').innerHTML = list.length ? list.map((p, i) => {
      const [cls, txt] = statusOf(p);
      const offered = ['chat', 'voice', 'video'].filter(m => p[`offers_${m}`]);
      const from = Math.min(...offered.map(m => p.prices[m]));
      return `<a class="card pcard reveal" style="--d:${(i % 3) * 0.08}s" href="#/p/${p.user_id}">
        <div class="cover"><div class="art">${faceHtml(p.name, p.avatar_hue, p.photo, true)}</div>
          <span class="st-badge"><span class="d ${cls}"></span>${txt}${!p.online && p.has_schedule ? ' · ' + t('card.bookable') : ''}</span>
          <span class="price">${t('card.from', { x: (p.currency !== p.price_currency ? '≈ ' : '') + money(from, p.price_currency) })}</span></div>
        <div class="body"><div class="row between"><span class="name">${esc(p.name)} <span title="${esc(countryName(p.country))}">${flag(p.country)}</span></span>${ratingHtml(p)}</div>
          <div class="headline">${esc(p.headline)}</div>
          <div class="row" style="gap:6px"><span class="tag">${(CAT_STYLE[p.category] || ['💬'])[0]} ${esc(t('cat.' + p.category))}</span>${reliabilityHtml(p)}</div>
          <div class="muted small">🗣️ ${esc(p.languages)}</div>
          <div class="rates">${offered.map(m => `<span class="rate">${MODES[m][0]} ${priceTxt(p, m)}</span>`).join('')}</div></div></a>`;
    }).join('') : `<div class="empty" style="grid-column:1/-1"><span class="big">🔍</span>${t('people.none')}</div>`;
    observeReveal();
  }
  await load();
}

async function becomeProvider() {
  if (!state.me) { location.hash = '#/signup?provider'; return; }
  if (state.me.role !== 'client') { location.hash = '#/dashboard'; return; }
  const ok = await confirmModal('Switch to a provider account?',
    `<p>Your account will become a provider account, so you can list your skill and take sessions. Your wallet balance stays with you.</p>
     <p>Provider accounts can't book other providers. If you also want to book sessions, use a separate client account.</p>`, 'Switch to provider');
  if (!ok) return;
  await guard(async () => { state.me = await api('/api/become-provider', { method: 'POST' }); toast('You\'re now a provider. Set up your profile below.'); location.hash = '#/dashboard'; })();
}

async function profile(id) {
  const p = await api(`/api/providers/${id}?currency=${state.cur}`);
  const [cls, txt] = statusOf(p);
  const canBook = !state.me || state.me.role === 'client';
  const offered = ['chat', 'voice', 'video'].filter(m => p[`offers_${m}`]);
  view.innerHTML = `<div class="profile">
    <div class="stack">
      <div class="card phead"><div class="banner" style="background:${(CAT_STYLE[p.category] || ['', '#eee'])[1]}">${bannerArt(p.avatar_hue)}</div>
        <div class="inner">${avatar(p.name, p.avatar_hue, 116, cls, p.photo)}
        <h1>${esc(p.name)} ${p.country ? `<span class="flagtag" title="${esc(countryName(p.country))}">${flag(p.country)}</span>` : ''}</h1><div class="muted" style="font-size:16px">${esc(p.headline)}</div>
        <div class="row small" style="margin-top:10px"><span class="status ${cls}">● ${txt}</span>${ratingHtml(p)}<span class="muted">${p.sessions} sessions</span><span class="muted">🗣️ ${esc(p.languages)}</span>${p.country ? `<span class="muted">📍 ${esc(countryName(p.country))}</span>` : ''}${reliabilityHtml(p)}</div>
        <div style="margin-top:14px"><span class="tag">${(CAT_STYLE[p.category] || ['💬'])[0]} ${esc(t('cat.' + p.category))}</span>${p.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div></div>
      </div>
      ${p.has_schedule ? `<div class="card stack" id="bookcard"><h3>${t('p.book')}</h3>
        <div class="form-grid"><div><label>${t('p.type')}</label><select id="bmode">${offered.map(m => `<option value="${m}">${MODES[m][0]} ${MODES[m][1]} · ${priceTxt(p, m)}/min</option>`).join('')}</select></div>
        <div><label>${t('p.length')}</label><select id="bdur">${state.meta.durations.map(d => `<option value="${d}" ${d === 30 ? 'selected' : ''}>${t('p.minutes', { n: d })}</option>`).join('')}</select></div></div>
        <div id="days" class="days"></div><div id="slotlist" class="slots"></div>
        <p class="muted small">${t('p.tzNote', { x: esc(MY_TZ) })} You pay now; we hold it until the session. Full refund if ${esc(p.name)} doesn't show, or if you cancel ${state.meta.free_cancel_hours}+ hours ahead.</p></div>` : ''}
      <div class="card"><h3>${t('p.about')}</h3><div class="bio">${esc(p.bio)}</div></div>
      <div class="card"><h3>${t('p.reviews')}</h3>${p.reviews.length ? p.reviews.map(r => `<div style="padding:10px 0;border-bottom:1px solid var(--border)">
        <div class="row between"><b>${esc(r.client_name)}</b><span class="stars">${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)}</span></div>
        ${r.body ? `<div>${esc(r.body)}</div>` : ''}<div class="muted small">${when(r.created_at)}</div></div>`).join('') : `<p class="muted">${t('p.noReviews')}</p>`}</div>
    </div>
    <div class="card book stack" style="position:sticky;top:80px">
      <h3>${t('p.talkNow')}</h3>
      ${state.me?.role === 'client' ? `<div class="talktime"><span>👛 ${money(state.me.balance_cents)}</span><a href="#" id="rchg">${t('p.recharge')}</a></div>` : ''}
      ${offered.map(m => { const r = p.prices[m], mins = state.me?.role === 'client' && r ? Math.floor(state.me.balance_cents / r) : null; return `<div class="mode">
        <div><b>${MODES[m][0]} ${MODES[m][1]}</b><div class="muted small">${t('p.perMin', { x: priceTxt(p, m) })}${mins != null ? ` · <span class="${mins >= state.meta.min_start_minutes ? 'good' : 'bad'}">${mins >= state.meta.min_start_minutes ? t('p.talkTime', { n: mins }) : t('p.needMin', { n: state.meta.min_start_minutes })}</span>` : ''}</div></div>
        <button class="btn ${p.online && !p.busy ? 'primary' : ''}" data-mode="${m}" ${p.online && !p.busy ? '' : 'disabled'}>${t('p.start')}</button></div>`; }).join('')}
      ${!p.online ? `<div class="notice small">${esc(p.name)} is offline right now.${p.has_schedule ? ' Book a time instead.' : ''}</div>` : p.busy ? '<div class="notice warn small">In another session — try again in a few minutes.</div>' : ''}
      ${!canBook ? '<div class="notice small">You\'re logged in as a provider. Use a client account to book.</div>' : ''}
      <p class="muted small">Paid from your wallet, per minute, only once you're both connected. You need ${state.meta.min_start_minutes} minutes of balance to start; we'll warn you before it runs out.</p>
      ${state.me ? `<a href="#" class="small" id="report">Report this profile</a>` : ''}
    </div></div>`;
  $('#rchg') && ($('#rchg').onclick = e => { e.preventDefault(); rechargeModal({ onDone: () => profile(id) }); });
  $$('[data-mode]').forEach(b => b.onclick = withRecharge(async () => {
    if (!state.me) { location.hash = '#/login'; return; }
    if (!canBook) throw new Error('Provider accounts can\'t book sessions');
    const call = await api('/api/calls', { body: { provider_id: p.user_id, mode: b.dataset.mode } });
    waitingModal(call, p);
  }));
  $('#report') && ($('#report').onclick = e => { e.preventDefault(); reportModal(p.user_id, null); });
  if (p.has_schedule) bookingWidget(p, canBook);
}

function bannerArt(hue) {
  const c = `hsl(${hue} 70% 60%)`;
  return `<svg viewBox="0 0 800 150" preserveAspectRatio="xMidYMid slice"><g opacity=".55">
    <circle cx="690" cy="20" r="90" fill="${c}"/><circle cx="560" cy="150" r="60" fill="#fff" opacity=".5"/>
    <path d="M0 110 C120 60 220 150 360 100 S600 60 800 120 V150 H0Z" fill="#fff" opacity=".45"/>
    <circle cx="120" cy="30" r="10" fill="${c}"/><circle cx="160" cy="60" r="5" fill="${c}"/><circle cx="420" cy="34" r="7" fill="#fff"/></g></svg>`;
}

function bookingWidget(p, canBook) {
  let slots = [], price = 0, day = null;
  const dayKey = ts => new Date(ts * 1000).toDateString();
  async function load() {
    const r = await api(`/api/providers/${p.user_id}/slots?mode=${$('#bmode').value}&duration=${$('#bdur').value}&currency=${state.cur}`);
    slots = r.slots; price = r.price_cents;
    const days = [...new Set(slots.map(dayKey))];
    if (!days.includes(day)) day = days[0] || null;
    $('#days').innerHTML = days.length ? days.map(d => { const dt = new Date(d); return `<button class="day ${d === day ? 'on' : ''}" data-d="${esc(d)}"><span>${dt.toLocaleDateString([], { weekday: 'short' })}</span><b>${dt.getDate()}</b><span>${dt.toLocaleDateString([], { month: 'short' })}</span></button>`; }).join('') : '<p class="muted">No open times in the next two weeks.</p>';
    drawSlots();
  }
  function drawSlots() {
    $$('.day').forEach(b => b.classList.toggle('on', b.dataset.d === day));
    const list = slots.filter(s => dayKey(s) === day);
    $('#slotlist').innerHTML = list.map(s => `<button class="slot" data-s="${s}">${timeOnly(s)}</button>`).join('');
  }
  $('#days').onclick = e => { const b = e.target.closest('.day'); if (b) { day = b.dataset.d; drawSlots(); } };
  $('#bmode').onchange = $('#bdur').onchange = guard(load);
  $('#slotlist').onclick = withRecharge(async e => {
    const b = e.target.closest('.slot'); if (!b) return;
    if (!state.me) { location.hash = '#/login'; return; }
    if (!canBook) throw new Error('Use a client account to book sessions');
    const start = +b.dataset.s, mode = $('#bmode').value, d = +$('#bdur').value;
    const ok = await confirmModal(`Book ${esc(p.name)}?`, `
      <p><b>${MODES[mode][0]} ${d}-minute ${MODES[mode][1].toLowerCase()}</b><br>${when(start)} (your time)</p>
      <p><b>${money(price)}</b> is taken from your wallet now and held by TalkNest until the session happens.</p>
      <ul class="small"><li>Provider doesn't join within ${state.meta.no_show_grace_min} min → full refund, automatically.</li>
      <li>Provider joins late → you still get the full ${d} minutes.</li>
      <li>Cancel ${state.meta.free_cancel_hours}+ hours before → full refund. Later → ${state.meta.late_cancel_refund * 100}% back.</li>
      <li>If you don't show up, the session isn't refunded.</li>
      <li>You have ${state.meta.dispute_window_hours}h after the session to report a problem before the provider is paid.</li></ul>`, `Pay ${money(price)} & book`);
    if (!ok) return;
    try {
      await api('/api/bookings', { body: { provider_id: p.user_id, mode, duration: d, start } });
    } catch (err) { await load(); throw err; }
    await refreshMe(); toast('Booked! You\'ll get a reminder 15 minutes before.'); location.hash = '#/sessions';
  });
  guard(load)();
}

function waitingModal(call, p) {
  modal(`<div class="row" style="justify-content:center">${avatar(p.name, p.avatar_hue, 84, null, p.photo)}</div>
    <h2>Calling ${esc(p.name)}…</h2><p class="muted">Waiting for them to accept. You won't be charged until you're both connected.</p>
    <button class="btn" id="cancel">Cancel</button>`);
  $('.modal .avatar').classList.add('ring');
  state.pendingCall = call;
  $('#cancel').onclick = guard(async () => { await api(`/api/calls/${call.id}/decline`, { method: 'POST' }); closeModal(); });
}

function reportModal(userId, callId) {
  modal(`<h3>Report</h3><p class="muted small">Tell us what happened. Our team reviews every report.</p>
    <textarea id="rr" rows="4" placeholder="Describe the issue"></textarea>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="rc">Cancel</button><button class="btn danger" id="rs">Send report</button></div>`);
  $('#rc').onclick = closeModal;
  $('#rs').onclick = guard(async () => { await api('/api/report', { body: { reported_id: userId, call_id: callId, reason: $('#rr').value } }); closeModal(); toast('Report sent. Thank you.'); });
}

const authArt = (title, sub) => `<div class="authart"><div class="faces">
    ${[['Amara Okafor', 18, 120, 8, 10], ['Leo Marchetti', 160, 86, 60, 6], ['Priya Nair', 280, 98, 26, 36], ['Jonas Weber', 215, 70, 68, 40], ['Mei Tanaka', 330, 78, 8, 58]]
      .map(([n, h, sz, x, y], i) => `<div class="avatar" style="width:${sz}px;height:${sz}px;left:${x}%;top:${y}%;animation-delay:${-i * 1.3}s"><div class="face">${portrait(n, h)}</div></div>`).join('')}
  </div><h2>${title}</h2><p>${sub}</p></div>`;

function login() {
  view.innerHTML = `<div class="authwrap">${authArt(t('a.welcomeArt'), t('a.welcomeSub'))}<div class="auth stack"><h2>${t('a.welcome')}</h2>
    <form id="f" class="stack"><div><label>${t('a.email')}</label><input name="email" type="email" required autocomplete="email"></div>
    <div><label>${t('a.password')}</label><input name="password" type="password" required autocomplete="current-password"></div>
    <button class="btn primary block lg">${t('a.loginBtn')}</button></form>
    <p class="muted small">${t('a.new')} <a href="#/signup">${t('a.createLink')}</a> · <a href="#/signup?provider">${t('nav.become')}</a></p></div></div>`;
  $('#f').onsubmit = guard(async e => {
    e.preventDefault(); const fd = Object.fromEntries(new FormData(e.target));
    state.me = await api('/api/login', { body: fd }); await syncPrefs(); connectWS();
    location.hash = { provider: '#/dashboard', admin: '#/admin' }[state.me.role] || '#/';
  });
}

function signup() {
  let role = location.hash.includes('provider') ? 'provider' : 'client';
  view.innerHTML = `<div class="authwrap">${authArt(t('a.createArt'), t('a.createSub'))}<div class="auth stack"><h2>${t('a.create')}</h2>
    <div class="seg"><button data-r="client"><span class="emo">💬</span><b>${t('a.talk')}</b><span class="muted small">${t('a.talkSub')}</span></button>
    <button data-r="provider"><span class="emo">🎧</span><b>${t('a.offer')}</b><span class="muted small">${t('a.offerSub')}</span></button></div>
    <form id="f" class="stack"><div><label id="nl">${t('a.name')}</label><input name="name" required maxlength="60"></div>
    <div><label>${t('a.email')}</label><input name="email" type="email" required autocomplete="email"></div>
    <div><label>${t('a.pw8')}</label><input name="password" type="password" minlength="8" required autocomplete="new-password"></div>
    <div><label>Where are you?</label><select name="country">${COUNTRIES.map(c => `<option value="${c}" ${c === REGION ? 'selected' : ''}>${flag(c)} ${esc(countryName(c))} — pay in ${c === 'IN' ? '₹ INR' : '$ USD'}</option>`).join('')}<option value="">🌍 Other country — pay in $ USD</option></select></div>
    <label class="check"><input type="checkbox" name="over_18" required> ${t('a.over18')}</label>
    <label class="check"><input type="checkbox" name="agree_terms" required> I agree to the <a href="#/guidelines" target="_blank">community guidelines</a> (no sexual content, harassment, or off-platform payments).</label>
    <div id="pnote" class="notice small"></div>
    <button class="btn primary block lg">${t('a.createBtn')}</button></form>
    <p class="muted small">${t('a.have')} <a href="#/login">${t('nav.login')}</a></p></div></div>`;
  const draw = () => {
    $$('[data-r]').forEach(b => b.classList.toggle('on', b.dataset.r === role));
    $('#nl').textContent = role === 'provider' ? 'Display name (shown on your profile)' : t('a.name');
    $('#pnote').style.display = role === 'provider' ? '' : 'none';
    $('#pnote').innerHTML = `Providers pay a one-time <b>${money(mcfg('INR').listing_fee, 'INR')} (India) or ${money(mcfg('USD').listing_fee, 'USD')} (US)</b> listing fee, set their own rates and hours, and keep <b>${100 - state.meta.commission * 100}%</b> of every session.
      Showing up matters: ${state.meta.max_strikes} missed or cancelled bookings in 30 days suspends your listing.`;
  };
  $$('[data-r]').forEach(b => b.onclick = () => { role = b.dataset.r; draw(); });
  draw();
  $('#f').onsubmit = guard(async e => {
    e.preventDefault(); const f = e.target;
    state.me = await api('/api/signup', { body: { name: f.name.value, email: f.email.value, password: f.password.value, role, over_18: f.over_18.checked, agree_terms: f.agree_terms.checked, currency: state.cur, language: state.lang, country: f.country.value } });
    connectWS(); location.hash = role === 'provider' ? '#/dashboard' : '#/wallet';
  });
}

const TXICON = { topup: '💳', bonus: '🎁', session: '💬', booking_hold: '📅', refund: '↩️', earning: '💰', payout: '🏦', listing_fee: '🏷️' };
async function wallet() {
  needLogin(); await refreshMe();
  const me = state.me, txs = await api('/api/wallet/transactions');
  const isP = me.role === 'provider';
  const spent = txs.filter(t => ['session', 'booking_hold'].includes(t.kind)).reduce((s, t) => s - t.amount_cents, 0);
  const bonus = txs.filter(t => t.kind === 'bonus').reduce((s, t) => s + t.amount_cents, 0);
  view.innerHTML = `<div class="wallet-layout">
    <div class="stack">
      <div class="wallet-hero">
        <div class="wh-top"><span>${isP ? 'Earnings wallet' : t('w.wallet')}</span><span class="chipico">👛</span></div>
        <div class="wh-bal">${money(me.balance_cents)}</div>
        ${isP ? `<div class="wh-sub">${money(me.withdrawable_cents)} withdrawable${me.held_cents ? ` · ${money(me.held_cents)} pending (released ${state.meta.dispute_window_hours}h after each session)` : ''}</div>
          <button class="btn" id="wd" style="margin-top:16px;background:#fff;color:#1f1a2e;border-color:#fff" ${me.withdrawable_cents < mcfg().min_withdraw ? 'disabled' : ''}>Withdraw to bank</button>
          <div class="wh-sub" style="margin-top:6px">Minimum ${money(mcfg().min_withdraw)}</div>`
        : `<div class="wh-stats"><div><span>${t('w.spent')}</span><b>${money(spent)}</b></div><div><span>${t('w.bonus')}</span><b>${money(bonus)}</b></div></div>`}
        <div class="wh-deco"></div>
      </div>
      ${!isP ? `<div class="card"><h3>How your wallet works</h3>
        <ul class="howlist"><li><i>💳</i><span><b>Recharge once, talk anytime.</b> Every chat, call or booking is paid from this balance, with no card needed each time.</span></li>
        <li><i>⏱️</i><span><b>Per-minute billing</b> starts only when you're both connected. You need ${state.meta.min_start_minutes} minutes of balance to start.</span></li>
        <li><i>🔔</i><span><b>Low-balance warning</b> ${state.meta.low_balance_minutes} minutes before you run out. Recharge without leaving the call.</span></li>
        <li><i>↩️</i><span><b>Refunds come back here</b> instantly: no-shows, cancellations, or unused time.</span></li></ul></div>
        <div class="card row between"><div><b>Want to offer your own skill?</b><div class="muted small">Switch this account to a provider account.</div></div><button class="btn" id="becomeP">Become a provider</button></div>` : ''}
    </div>
    ${!isP ? `<div class="card stack"><h2 style="margin:0">${t('w.title')}</h2><div id="wpanel" class="stack"></div></div>` : '<div></div>'}
  </div>
  <div class="card" style="margin-top:20px"><h3>${t('w.transactions')}</h3>${txs.length ? `<div class="txlist">${txs.map(t => `<div class="tx"><span class="txicon">${TXICON[t.kind] || '•'}</span>
    <div style="flex:1;min-width:0"><div class="txnote">${esc(t.note)}</div><div class="muted small">${when(t.created_at)}</div></div>
    <b class="${t.amount_cents >= 0 ? 'amt-pos' : 'amt-neg'}">${t.amount_cents >= 0 ? '+' : ''}${money(t.amount_cents)}</b></div>`).join('')}</div>` : '<p class="muted">No transactions yet.</p>'}</div>`;
  if (!isP) rechargePanel($('#wpanel'), { onDone: wallet });
  $('#wd') && ($('#wd').onclick = guard(async () => { state.me = await api('/api/wallet/withdraw', { method: 'POST' }); toast('Payout requested'); wallet(); }));
  $('#becomeP') && ($('#becomeP').onclick = becomeProvider);
}

const minToTime = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const timeToMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

async function dashboard() {
  needLogin(); await refreshMe();
  const me = state.me; if (me.role !== 'provider') { location.hash = '#/'; return; }
  const p = me.provider, calls = await api('/api/calls');
  const upcoming = calls.filter(c => c.kind === 'scheduled' && ['booked', 'active'].includes(c.status)).reverse();
  const sched = p.schedule.days || {};
  const schedTz = p.has_schedule ? p.schedule.tz : MY_TZ;
  view.innerHTML = `<div class="stack">
    <div class="row between"><h1 style="margin:0">Hi, ${esc(me.name)} 👋</h1>
      ${p.listing_paid && !p.suspended ? `<a href="#/p/${me.id}" class="btn">View public profile</a>` : ''}</div>
    ${p.suspended ? `<div class="notice bad"><b>Your listing is suspended</b> after ${p.strikes} missed or cancelled bookings in 30 days. You can't take new sessions. Contact support to appeal.</div>`
      : p.strikes ? `<div class="notice warn">You have <b>${p.strikes} of ${state.meta.max_strikes}</b> strikes (missed or cancelled bookings in the last 30 days). At ${state.meta.max_strikes} your listing is suspended.</div>` : ''}
    ${!p.listing_paid ? `<div class="card row between" style="border-color:var(--accent)"><div><h3 style="margin:0">Activate your listing</h3>
      <p class="muted" style="margin:4px 0 0">One-time ${money(mcfg().listing_fee)} fee to appear in search and start taking sessions.</p></div>
      <button class="btn primary lg" id="pay">Pay ${money(mcfg().listing_fee)}</button></div>` : ''}
    <div class="grid">
      <div class="card statcard" data-emoji="📡"><div class="muted">Take instant calls</div><label class="switch" style="margin-top:8px"><input type="checkbox" id="avail" ${p.available ? 'checked' : ''}><span></span><b id="availtxt">${p.available ? 'Online' : 'Offline'}</b></label>
        <p class="muted small" style="margin-bottom:0">Keep this tab open while online. Booked sessions don't need this.</p></div>
      <div class="card statcard" data-emoji="💰"><div class="muted">Available balance</div><div class="stat">${money(me.balance_cents)}</div><div class="muted small">${money(me.held_cents)} pending · <a href="#/wallet">Withdraw →</a></div></div>
      <div class="card statcard" data-emoji="✔️"><div class="muted">Reliability</div><div class="stat">${p.reliability == null ? '—' : p.reliability + '%'}</div><div class="muted small">${p.sessions} sessions · ${p.rating ? '★ ' + p.rating : 'no ratings yet'}</div></div>
    </div>
    <div class="card"><h3>Upcoming bookings</h3>${upcoming.length ? upcomingList(upcoming) : '<p class="muted">No bookings yet. Make sure your hours are set below.</p>'}</div>
    <form class="card stack" id="sf"><div class="row between"><h3 style="margin:0">Hours you take bookings</h3><span class="muted small">Timezone: <b>${esc(schedTz)}</b></span></div>
      <p class="muted small" style="margin:0">Clients can book any ${state.meta.durations.join('/')}-minute slot inside these hours, at least 1 hour ahead. If you don't show up within ${state.meta.no_show_grace_min} minutes, the client is refunded and you get a strike.</p>
      <div class="sched">${DAYS.map((d, i) => { const w = (sched[i] || [])[0]; return `<div class="schedrow" data-day="${i}">
        <label class="check" style="min-width:130px"><input type="checkbox" class="on" ${w ? 'checked' : ''}> ${d}</label>
        <input type="time" class="from" step="1800" value="${minToTime(w ? w[0] : 540)}"><span class="muted">to</span><input type="time" class="to" step="1800" value="${minToTime(w ? w[1] : 1020)}"></div>`; }).join('')}</div>
      <button class="btn primary">Save hours</button></form>
    <form class="card stack" id="pf"><h3>Your profile</h3>
      <div class="photo-up">${avatar(me.name, p.avatar_hue, 96, null, p.photo)}<div><b>Profile photo</b><div class="muted small">A clear, friendly photo of your face gets far more bookings. JPG/PNG, up to 2.5 MB.</div>
        <label class="btn" style="margin-top:8px;display:inline-flex">📷 ${p.photo ? 'Change photo' : 'Upload photo'}<input type="file" id="photo" accept="image/jpeg,image/png,image/webp" hidden></label></div></div>
      <div><label>Headline</label><input name="headline" maxlength="100" placeholder="e.g. Licensed therapist · anxiety & stress" value="${esc(p.headline)}"></div>
      <div class="form-grid"><div><label>Category</label><select name="category">${state.meta.categories.map(c => `<option ${c === p.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
        <div><label>Languages you speak</label><input name="languages" value="${esc(p.languages)}" placeholder="English, Hindi, Spanish"></div>
        <div><label>${t('s.country')}</label><select name="country"><option value="">—</option>${COUNTRIES.map(c => `<option value="${c}" ${c === p.country ? 'selected' : ''}>${flag(c)} ${esc(countryName(c))}</option>`).join('')}</select></div></div>
      <div><label>About you</label><textarea name="bio" rows="6" maxlength="2000" placeholder="What do you offer? What's a session with you like?">${esc(p.bio)}</textarea></div>
      <div><label>Tags (comma separated)</label><input name="tags" value="${esc(p.tags.join(', '))}"></div>
      <div class="form-grid">${['chat', 'voice', 'video'].map(m => `<div class="card" style="padding:14px;box-shadow:none">
        <label class="check"><input type="checkbox" name="offers_${m}" ${p[`offers_${m}`] ? 'checked' : ''}> Offer ${MODES[m][1].toLowerCase()}</label>
        <label style="margin-top:8px">Rate (${state.cur === 'INR' ? '₹' : '$'} per minute)</label><input name="rate_${m}" type="number" min="0" max="${mcfg().max_rate / 100}" step="${state.cur === 'INR' ? '1' : '0.05'}" value="${state.cur === 'INR' ? p[`rate_${m}`] / 100 : (p[`rate_${m}`] / 100).toFixed(2)}">
        <div class="muted small" data-keep="${m}"></div></div>`).join('')}</div>
      <button class="btn primary">Save profile</button></form></div>`;
  const keep = () => ['chat', 'voice', 'video'].forEach(m => { $(`[data-keep="${m}"]`).textContent = `You keep ${money(Math.round(+$(`[name=rate_${m}]`).value * 100 * (1 - state.meta.commission)))}/min`; });
  keep(); $('#pf').oninput = keep;
  bindUpcoming(dashboard);
  $('#photo').onchange = guard(async e => {
    const f = e.target.files[0]; if (!f) return;
    const img = await createImageBitmap(f);
    const side = Math.min(img.width, img.height), cv = document.createElement('canvas'); cv.width = cv.height = Math.min(640, side);
    cv.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, cv.width, cv.height);
    state.me = await api('/api/provider/photo', { body: { data_url: cv.toDataURL('image/jpeg', .88) } });
    toast('Photo updated'); dashboard();
  });
  $('#pay') && ($('#pay').onclick = guard(async () => { state.me = await api('/api/provider/pay-listing', { method: 'POST' }); toast('Listing activated 🎉'); dashboard(); }));
  $('#avail').onchange = guard(async e => {
    try { state.me = await api('/api/provider/availability', { body: { available: e.target.checked } }); }
    catch (err) { e.target.checked = false; throw err; }
    $('#availtxt').textContent = e.target.checked ? 'Online' : 'Offline';
  });
  $('#sf').onsubmit = guard(async e => {
    e.preventDefault();
    const days = {};
    $$('.schedrow').forEach(r => { if ($('.on', r).checked) days[r.dataset.day] = [[timeToMin($('.from', r).value), timeToMin($('.to', r).value)]]; });
    state.me = await api('/api/provider/schedule', { method: 'PUT', body: { tz: schedTz, days } }); toast('Hours saved');
  });
  $('#pf').onsubmit = guard(async e => {
    e.preventDefault(); const f = e.target;
    const body = { headline: f.headline.value, bio: f.bio.value, category: f.category.value, tags: f.tags.value, languages: f.languages.value };
    for (const m of ['chat', 'voice', 'video']) { body[`offers_${m}`] = f[`offers_${m}`].checked; body[`rate_${m}`] = Math.round(parseFloat(f[`rate_${m}`].value || 0) * 100); }
    body.country = f.country.value;
    state.me = await api('/api/provider/profile', { method: 'PUT', body }); toast('Profile saved');
  });
}

function cancelPolicyText(c) {
  if (c.you_are === 'provider') return `<p>The client gets a <b>full refund</b> and this counts as a <b>strike</b> on your reliability. ${state.meta.max_strikes} strikes in 30 days suspends your listing.</p>`;
  const hrs = (c.scheduled_start - serverNow()) / 3600;
  return hrs >= state.meta.free_cancel_hours
    ? `<p>It's more than ${state.meta.free_cancel_hours} hours away, so you get a <b>full refund of ${money(c.escrow_cents)}</b>.</p>`
    : `<p>It's less than ${state.meta.free_cancel_hours} hours away, so you get <b>${money(Math.round(c.escrow_cents * state.meta.late_cancel_refund))}</b> back (${state.meta.late_cancel_refund * 100}%). The rest goes to the provider for holding the slot.</p>`;
}

function upcomingList(list) {
  return `<div class="upcoming">${list.map(c => {
    const other = c.you_are === 'client' ? c.provider_name : c.client_name;
    const opensIn = c.scheduled_start - state.meta.early_join_min * 60 - serverNow();
    const join = c.status === 'active' || opensIn <= 0;
    return `<div class="up"><div class="when"><b>${new Date(c.scheduled_start * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</b><span>${timeOnly(c.scheduled_start)}</span></div>
      <div style="flex:1"><b>${MODES[c.mode][0]} ${c.duration_min}-min ${c.mode} with ${esc(other)}</b>
      <div class="muted small">${c.you_are === 'client' ? `${money(c.escrow_cents)} paid · held until the session` : `you'll earn ${money(c.my_amount)}`}${c.status === 'active' ? ' · <b style="color:var(--good)">live now</b>' : ''}</div></div>
      <div class="row">${join ? `<a class="btn primary" href="#/room/${c.id}">Join room</a>` : `<span class="muted small">Room opens ${state.meta.early_join_min} min before</span>`}
      ${c.status === 'booked' && c.scheduled_start > serverNow() ? `<button class="btn" data-cancel="${c.id}">Cancel</button>` : ''}</div></div>`;
  }).join('')}</div>`;
}

function bindUpcoming(reload) {
  $$('[data-cancel]').forEach(b => b.onclick = guard(async () => {
    const c = await api(`/api/calls/${b.dataset.cancel}`);
    if (!await confirmModal('Cancel this booking?', cancelPolicyText(c), 'Cancel booking', true)) return;
    await api(`/api/calls/${c.id}/cancel`, { method: 'POST' }); await refreshMe(); toast('Booking cancelled'); reload();
  }));
}

function historyTable(calls) {
  if (!calls.length) return '<p class="muted">Nothing here yet.</p>';
  return `<div class="tablewrap"><table><tr><th>When</th><th>With</th><th>Type</th><th>Status</th><th>Amount</th><th></th></tr>${calls.map(c => {
    const other = c.you_are === 'client' ? c.provider_name : c.client_name;
    const ts = c.scheduled_start || c.created_at;
    let amount = money(c.my_amount) + (c.you_are === 'client' && c.refund_cents ? ` <span class="muted small">(${money(c.refund_cents)} refunded)</span>` : '');
    const payout = { held: '⏳ payout on hold', disputed: '⚠️ under review', released: '✔ paid out', refunded: '↩ refunded' }[c.payout_status] || '';
    const acts = [];
    if (c.status === 'active') acts.push(`<a class="btn primary" href="#/room/${c.id}">Rejoin</a>`);
    if (c.you_are === 'client' && c.payout_status === 'held' && c.release_at > serverNow()) acts.push(`<button class="btn" data-dispute="${c.id}">Report problem</button>`);
    if (c.you_are === 'client' && c.started_at && ['ended', 'completed'].includes(c.status) && !c.reviewed) acts.push(`<button class="btn" data-review="${c.id}">Review</button>`);
    return `<tr><td class="muted">${when(ts)}</td><td>${esc(other)}</td><td>${MODES[c.mode][0]} ${c.kind === 'scheduled' ? c.duration_min + '-min booking' : 'instant ' + c.mode}</td>
      <td><span class="st st-${c.status}">${STATUS[c.status] || c.status}</span><div class="muted small">${esc(c.end_reason || '')}${payout ? ' · ' + payout : ''}</div></td>
      <td>${amount}</td><td><div class="row" style="justify-content:flex-end">${acts.join('')}</div></td></tr>`;
  }).join('')}</table></div>`;
}

async function sessions() {
  needLogin();
  const [calls, notes] = await Promise.all([api('/api/calls'), api('/api/notifications')]);
  const upcoming = calls.filter(c => c.kind === 'scheduled' && ['booked', 'active'].includes(c.status)).reverse();
  const past = calls.filter(c => !['booked', 'pending'].includes(c.status) && !(c.kind === 'scheduled' && c.status === 'active'));
  view.innerHTML = `<div class="stack">
    <div class="card"><h2>Upcoming</h2>${upcoming.length ? upcomingList(upcoming) : `<p class="muted">Nothing booked. ${state.me.role === 'client' ? '<a href="#/">Find someone to talk to →</a>' : ''}</p>`}</div>
    ${notes.length ? `<div class="card"><h3>Notifications</h3><div class="notes">${notes.slice(0, 8).map(n => `<a class="note ${n.read ? '' : 'unread'}" href="${esc(n.link || '#/sessions')}"><span>${esc(n.body)}</span><span class="muted small">${when(n.created_at)}</span></a>`).join('')}</div></div>` : ''}
    <div class="card"><h2>History</h2>${historyTable(past)}</div></div>`;
  bindUpcoming(sessions);
  $$('[data-review]').forEach(b => b.onclick = () => reviewModal(+b.dataset.review, sessions));
  $$('[data-dispute]').forEach(b => b.onclick = () => disputeModal(+b.dataset.dispute));
  if (state.me.unread) { await api('/api/notifications/read', { method: 'POST' }); state.me.unread = 0; renderNav(); }
}

function disputeModal(callId) {
  modal(`<h3>Report a problem with this session</h3>
    <p class="muted small" style="text-align:left">The provider's payout is frozen while our team reviews it. If we find the session didn't happen as booked (e.g. they left early, were abusive, or it wasn't what was offered), you'll be refunded.</p>
    <textarea id="dr" rows="4" placeholder="What went wrong?"></textarea>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="dc">Cancel</button><button class="btn danger" id="ds">Submit</button></div>`);
  $('#dc').onclick = closeModal;
  $('#ds').onclick = guard(async () => { await api(`/api/calls/${callId}/dispute`, { body: { reason: $('#dr').value } }); closeModal(); toast('Reported — payout frozen while we review.'); sessions(); });
}

function reviewModal(callId, after) {
  let stars = 5;
  modal(`<h3>How was your session?</h3><div class="starpick">${[1, 2, 3, 4, 5].map(i => `<button data-s="${i}">★</button>`).join('')}</div>
    <textarea id="rb" rows="3" placeholder="Optional: share a few words"></textarea>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="rc">Skip</button><button class="btn primary" id="rs">Submit</button></div>`);
  const draw = () => $$('[data-s]').forEach(b => b.classList.toggle('on', +b.dataset.s <= stars));
  $$('[data-s]').forEach(b => b.onclick = () => { stars = +b.dataset.s; draw(); }); draw();
  $('#rc').onclick = closeModal;
  $('#rs').onclick = guard(async () => { await api(`/api/calls/${callId}/review`, { body: { stars, body: $('#rb').value } }); closeModal(); toast('Thanks for the review!'); after?.(); });
}

async function admin() {
  needLogin(); if (state.me.role !== 'admin') { location.hash = '#/'; return; }
  const d = await api('/api/admin/overview');
  view.innerHTML = `<div class="stack"><h1>Admin</h1>
    <div class="grid"><div class="card"><div class="muted">Platform revenue</div><div class="stat" style="font-size:24px">${Object.entries(d.revenue).map(([c, v]) => money(v, c)).join('<br>') || '—'}</div>${Object.keys(d.tax).length ? `<div class="muted small">GST collected (owed): ${Object.entries(d.tax).map(([c, v]) => money(v, c)).join(', ')}</div>` : ''}</div>
      <div class="card"><div class="muted">Held for upcoming bookings</div><div class="stat" style="font-size:24px">${Object.entries(d.escrow).map(([c, v]) => money(v, c)).join('<br>') || '—'}</div></div>
      <div class="card"><div class="muted">Open disputes</div><div class="stat">${d.disputes.length}</div></div></div>
    <div class="card"><h3>Disputed sessions</h3>${d.disputes.length ? d.disputes.map(c => `<div class="up"><div style="flex:1"><b>#${c.id} · ${esc(c.client_name)} → ${esc(c.provider_name)}</b>
      <div class="muted small">${c.duration_min}-min ${c.mode} · ${when(c.scheduled_start)} · ${esc(c.end_reason || '')} · paid ${money(c.escrow_cents - c.refund_cents, c.client_currency)}, provider share ${money(c.payout_cents, c.provider_currency)}</div>
      <div style="margin-top:6px">“${esc(c.dispute_reason)}”</div></div>
      <div class="row"><button class="btn" data-res="release" data-id="${c.id}">Release to provider</button><button class="btn danger" data-res="refund" data-id="${c.id}">Refund client</button></div></div>`).join('') : '<p class="muted">No open disputes.</p>'}</div>
    <div class="card"><h3>Suspended providers</h3>${d.suspended.length ? d.suspended.map(s => `<div class="up"><div style="flex:1"><b>${esc(s.name)}</b> <span class="muted small">${esc(s.email)} · ${s.strikes} strikes in 30 days</span></div><button class="btn" data-unsus="${s.id}">Reinstate</button></div>`).join('') : '<p class="muted">None.</p>'}</div>
    <div class="card"><h3>Reports</h3>${d.reports.length ? `<div class="tablewrap"><table><tr><th>When</th><th>From</th><th>About</th><th>Reason</th></tr>${d.reports.map(r => `<tr><td class="muted">${when(r.created_at)}</td><td>${esc(r.reporter)}</td><td>${esc(r.reported)}${r.call_id ? ` (#${r.call_id})` : ''}</td><td>${esc(r.reason)}</td></tr>`).join('')}</table></div>` : '<p class="muted">No reports.</p>'}</div></div>`;
  $$('[data-res]').forEach(b => b.onclick = guard(async () => { await api(`/api/admin/calls/${b.dataset.id}/resolve`, { body: { action: b.dataset.res } }); toast('Resolved'); admin(); }));
  $$('[data-unsus]').forEach(b => b.onclick = guard(async () => { await api(`/api/admin/providers/${b.dataset.unsus}/unsuspend`, { method: 'POST' }); toast('Reinstated'); admin(); }));
}

function how() {
  const m = state.meta;
  view.innerHTML = `<div class="card stack prose"><h2>How TalkNest works</h2>
    <h3>For people looking to talk</h3>
    <ol><li><b>Add funds</b> to your wallet.</li><li><b>Talk now</b> with anyone online (pay per minute, only once you're both connected), or <b>book a time</b> that suits you.</li>
    <li>Booked sessions are <b>paid upfront and held by TalkNest</b>. The provider is only paid after the session has happened.</li></ol>
    <h3>Your protections</h3>
    <ul><li><b>Provider no-show:</b> if they haven't joined ${m.no_show_grace_min} minutes after the start time, you're refunded in full automatically.</li>
    <li><b>Provider late:</b> you still get your full booked time.</li>
    <li><b>Provider ends early:</b> unused minutes are refunded.</li>
    <li><b>Something wrong?</b> You have ${m.dispute_window_hours} hours after a session to report it. The provider's payout is frozen until we review.</li>
    <li><b>Cancelling:</b> ${m.free_cancel_hours}+ hours before → full refund. Later → ${m.late_cancel_refund * 100}% back. If you don't show up, it isn't refunded.</li></ul>
    <h3>For providers</h3>
    <ul><li>Pay a one-time ${money(mcfg().listing_fee)} listing fee, set your rates and weekly hours.</li>
    <li>Keep ${100 - m.commission * 100}% of every session. Booked-session earnings are released ${m.dispute_window_hours} hours after the session.</li>
    <li>If a client doesn't show up, you're still paid.</li>
    <li>Reliability is shown on your profile. ${m.max_strikes} missed or cancelled bookings in 30 days suspends your listing.</li></ul>
    <div class="row"><a class="btn primary" href="#/">Browse people</a><a class="btn" href="#/signup?provider">Become a provider</a></div></div>`;
}

function guidelines() {
  view.innerHTML = `<div class="card stack prose"><h2>Community guidelines</h2>
    <p>TalkNest is for genuine conversation, advice and companionship. To keep it safe for everyone:</p>
    <ul><li><b>18+ only.</b> Every account must belong to an adult.</li>
    <li><b>No sexual or explicit content</b>, and no requests for it. Friendly conversation means exactly that.</li>
    <li><b>No harassment, hate, threats, or recording others</b> without consent.</li>
    <li><b>Keep payments on TalkNest.</b> Asking for off-platform payment or contact details gets accounts removed, and you lose our refund protection.</li>
    <li><b>Show up.</b> Providers who miss or cancel bookings get strikes; ${state.meta.max_strikes} in 30 days suspends the listing.</li>
    <li><b>Be honest about credentials.</b> Therapy providers must hold the licence they claim. TalkNest isn't a crisis service — in an emergency, call your local emergency number.</li></ul>
    <p class="muted">Use the Report button in any session or profile and our team will review it.</p></div>`;
}

// ---------- session room ----------
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }; // add a TURN server for production

async function room(id) {
  needLogin();
  const call = await api(`/api/calls/${id}`);
  state.skew = call.server_now - Date.now() / 1000;
  const other = call.you_are === 'client' ? call.provider_name : call.client_name;
  const otherId = call.you_are === 'client' ? call.provider_id : call.client_id;
  const media = call.mode !== 'chat';
  state.room = { call, other, otherId, media, pc: null, stream: null, queue: [], ready: false, lastOffer: 0, mediaStarted: false, ended: false };
  const sched = call.kind === 'scheduled';
  view.innerHTML = `
    <div class="roombar"><div class="row">${avatar(other, call.avatar_hue, 48, null, call.you_are === 'client' ? call.provider_photo : '')}<div><b>${esc(other)}</b><div class="muted small">${MODES[call.mode][0]} ${MODES[call.mode][1]} · ${sched ? `${call.duration_min}-min booking · ${call.you_are === 'client' ? money(call.escrow_cents) + ' prepaid' : 'you earn ' + money(call.my_amount)}` : money(call.my_rate) + '/min'}</div></div></div>
      <div class="meter"><div><span class="muted small" id="tlabel">${sched ? 'Time left' : 'Time'}</span><b id="timer">—</b></div>
      ${!sched ? `<div><span class="muted small">${call.you_are === 'client' ? 'Spent' : 'Earned'}</span><b id="spent">$0.00</b></div>` : ''}
      ${!sched && call.you_are === 'client' ? `<div><span class="muted small">Balance</span><b id="bal">${money(state.me.balance_cents)}</b></div>` : ''}</div>
      <div class="row"><button class="btn" id="rep">Report</button><button class="btn danger" id="end">${sched ? 'Leave session' : 'End session'}</button></div></div>
    <div id="lowbal" class="lowbal" style="display:none"></div>
    <div id="lobby" class="card lobby" style="display:none"></div>
    <div class="room ${media ? '' : 'chat-only'}" id="roomgrid">
      ${media ? `<div class="stage"><video id="remote" autoplay playsinline></video>
        <div class="voice-face" id="face" ${call.mode === 'video' ? 'style="display:none"' : ''}><div>${avatar(other, call.avatar_hue, 130, null, call.you_are === 'client' ? call.provider_photo : '')}<h2 style="margin-top:14px">${esc(other)}</h2></div></div>
        ${call.mode === 'video' ? '<video id="local" autoplay playsinline muted></video>' : ''}
        <div class="conn" id="conn">Connecting…</div>
        <div class="controls"><button class="btn" id="mic">🎙️ Mute</button>${call.mode === 'video' ? '<button class="btn" id="cam">📷 Camera off</button>' : ''}</div></div>` : ''}
      <div class="card chatbox"><div class="head"><b>Chat</b></div><div class="msgs" id="msgs"></div>
        <form class="compose" id="cf"><input id="ci" placeholder="Type a message…" autocomplete="off" maxlength="2000"><button class="btn primary">Send</button></form></div>
    </div>`;
  call.messages.forEach(addMsg);
  $('#cf').onsubmit = e => { e.preventDefault(); const v = $('#ci').value.trim(); if (!v) return; wsSend({ type: 'chat', call_id: call.id, body: v }); $('#ci').value = ''; };
  $('#end').onclick = guard(async () => {
    const r = state.room;
    if (sched && r.call.status === 'active' && serverNow() < r.call.end_at) {
      const msg = r.call.you_are === 'provider'
        ? `<p>There's still time left. If you end now, the client is <b>refunded for the unused minutes</b>.</p>`
        : `<p>There's still time left. Leaving early isn't refunded. You won't be able to come back into this session.</p>`;
      if (!await confirmModal('End the session early?', msg, 'End session', true)) return;
    }
    if (r.call.status === 'booked') { location.hash = '#/sessions'; return; }
    const c = await api(`/api/calls/${r.call.id}/end`, { method: 'POST' }); onCallUpdate(c);
  });
  $('#rep').onclick = () => reportModal(otherId, call.id);
  state.room.timer = setInterval(tick, 1000);
  joinRoomMsg();
  applyRoomState();
}

function joinRoomMsg() { const r = state.room; if (r && ['booked', 'connecting', 'active'].includes(r.call.status)) wsSend({ type: 'join', call_id: r.call.id }); }

function tick() {
  const r = state.room; if (!r) return;
  const c = r.call;
  // Keep announcing presence until the session starts (handles the room opening and reconnects).
  if (c.status !== 'active' && Math.floor(serverNow()) % 5 === 0) joinRoomMsg();
  if (c.status === 'booked' || c.status === 'connecting') drawLobby();
  updateMeter();
}

function drawLobby() {
  const r = state.room, c = r.call, lob = $('#lobby'); if (!lob) return;
  const t = serverNow(), m = state.meta;
  const youJoined = c.you_are === 'client' ? c.client_joined_at : c.provider_joined_at;
  const themJoined = c.you_are === 'client' ? c.provider_joined_at : c.client_joined_at;
  let html;
  if (c.kind === 'instant') {
    html = `<h2>Connecting you with ${esc(r.other)}…</h2><p class="muted">Billing starts only once you're both here.</p>`;
  } else if (t < c.scheduled_start - m.early_join_min * 60) {
    html = `<h2>Room opens in ${dur(c.scheduled_start - m.early_join_min * 60 - t)}</h2><p class="muted">Your session with ${esc(r.other)} starts at <b>${timeOnly(c.scheduled_start)}</b>. Keep this page open — you'll be let in automatically.</p>`;
  } else {
    const graceLeft = c.scheduled_start + m.no_show_grace_min * 60 - t;
    const themTxt = themJoined ? `<span class="badge good">● ${esc(r.other)} is here</span>` : `<span class="badge">Waiting for ${esc(r.other)}…</span>`;
    let note = '';
    if (!themJoined && t >= c.scheduled_start) {
      note = c.you_are === 'client'
        ? `<div class="notice">If ${esc(r.other)} hasn't joined in <b>${dur(graceLeft)}</b>, you'll get a <b>full refund of ${money(c.escrow_cents)}</b> automatically.</div>`
        : `<div class="notice">If your client hasn't joined in <b>${dur(graceLeft)}</b>, the session is marked as a client no-show and you're still paid.</div>`;
    } else if (!themJoined) {
      note = `<p class="muted">Starts at ${timeOnly(c.scheduled_start)} (in ${dur(c.scheduled_start - t)}).</p>`;
    }
    html = `<h2>${youJoined ? 'You\'re in the room' : 'Joining…'}</h2><div class="row" style="justify-content:center">${themTxt}</div>${note}`;
  }
  lob.innerHTML = `<div class="row" style="justify-content:center;margin-bottom:18px"><div class="ring">${avatar(r.other, c.avatar_hue, 96, null, c.you_are === 'client' ? c.provider_photo : '')}</div></div>` + html;
}

function applyRoomState() {
  const r = state.room; if (!r || r.ended) return;
  const c = r.call;
  if (['booked', 'connecting'].includes(c.status)) {
    $('#lobby').style.display = ''; $('#roomgrid').style.display = 'none'; drawLobby();
  } else if (c.status === 'active') {
    $('#lobby').style.display = 'none'; $('#roomgrid').style.display = '';
    if (r.media && !r.mediaStarted) { r.mediaStarted = true; startMedia(); }
  } else endRoom();
  updateMeter();
}

function updateLowBalance() {
  const r = state.room, el = $('#lowbal'); if (!r || !el || r.call.kind !== 'instant' || r.call.status !== 'active') return;
  const left = r.minutesLeft ?? Infinity, low = left <= state.meta.low_balance_minutes;
  el.style.display = low ? '' : 'none';
  if (!low) return;
  el.innerHTML = r.call.you_are === 'client'
    ? `<span>⚠️ <b>${left <= 0 ? 'This is your last minute.' : `About ${left} minute${left === 1 ? '' : 's'} of balance left.`}</b> Recharge now so your ${r.call.mode} isn't cut off.</span><button class="btn accent" id="lbr">Recharge</button>`
    : `<span>⏳ The client's balance is running low (about ${left} min). The session may end soon.</span>`;
  $('#lbr') && ($('#lbr').onclick = () => rechargeModal({ onDone: () => { r.minutesLeft = Math.floor(state.me.balance_cents / (r.call.rate_cents || 1)); updateLowBalance(); updateMeter(); } }));
}

function updateMeter() {
  const r = state.room; if (!r || !$('#timer')) return;
  const c = r.call, t = c.ended_at || serverNow();
  if (c.kind === 'scheduled') {
    if (c.status === 'active') { $('#tlabel').textContent = 'Time left'; $('#timer').textContent = dur(c.end_at - t); }
    else { $('#tlabel').textContent = 'Starts'; $('#timer').textContent = timeOnly(c.scheduled_start); }
    return;
  }
  $('#timer').textContent = c.started_at ? dur(t - c.started_at) : '0:00';
  $('#spent').textContent = money(c.my_amount);
  if ($('#bal')) { const mins = c.rate_cents ? Math.floor(state.me.balance_cents / c.rate_cents) : null; $('#bal').innerHTML = money(state.me.balance_cents) + (mins != null ? ` <span class="muted small">≈${mins} min</span>` : ''); }
}

function addMsg(m) {
  const box = $('#msgs'); if (!box) return;
  const d = document.createElement('div');
  d.className = 'msg ' + (m.sender_id === state.me.id ? 'me' : 'them');
  d.textContent = m.body; box.append(d); box.scrollTop = box.scrollHeight;
}

async function startMedia() {
  const r = state.room, video = r.call.mode === 'video';
  try { r.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video }); }
  catch (e) { toast('Could not access your ' + (video ? 'camera/microphone' : 'microphone') + ': ' + e.message, true); r.stream = new MediaStream(); }
  if (state.room !== r) { r.stream.getTracks().forEach(t => t.stop()); return; }
  if (video && $('#local')) $('#local').srcObject = r.stream;
  $('#mic').onclick = () => { const t = r.stream.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('#mic').classList.toggle('off', !t.enabled); $('#mic').textContent = t.enabled ? '🎙️ Mute' : '🔇 Unmute'; };
  $('#cam') && ($('#cam').onclick = () => { const t = r.stream.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('#cam').classList.toggle('off', !t.enabled); $('#cam').textContent = t.enabled ? '📷 Camera off' : '📷 Camera on'; });
  r.ready = true;
  // Signaling: each side says hello; the client (caller) makes the offer when it hears one.
  sendRtc({ kind: 'hello' });
  r.queue.splice(0).forEach(handleSignal);
}

const sendRtc = data => wsSend({ type: 'rtc', call_id: state.room.call.id, data });

function newPC() {
  const r = state.room;
  r.pc?.close();
  const pc = new RTCPeerConnection(ICE);
  r.pc = pc;
  r.stream.getTracks().forEach(t => pc.addTrack(t, r.stream));
  pc.onicecandidate = e => e.candidate && sendRtc({ kind: 'ice', candidate: e.candidate });
  pc.ontrack = e => { const v = $('#remote'); if (v && v.srcObject !== e.streams[0]) v.srcObject = e.streams[0]; };
  pc.onconnectionstatechange = () => {
    const el = $('#conn'); if (!el) return;
    el.textContent = { connected: '● Connected', connecting: 'Connecting…', disconnected: 'Reconnecting…', failed: 'Connection failed' }[pc.connectionState] || pc.connectionState;
  };
  return pc;
}

async function handleSignal(d) {
  const r = state.room; if (!r) return;
  if (!r.ready) { r.queue.push(d); return; }
  try {
    if (d.kind === 'hello' && r.call.you_are === 'provider') { sendRtc({ kind: 'hello-back' }); return; }
    if ((d.kind === 'hello' || d.kind === 'hello-back') && r.call.you_are === 'client') {
      if (Date.now() - r.lastOffer < 3000 && r.pc && r.pc.connectionState !== 'failed') return;
      r.lastOffer = Date.now();
      const pc = newPC();
      await pc.setLocalDescription(await pc.createOffer());
      sendRtc({ kind: 'offer', sdp: pc.localDescription });
    } else if (d.kind === 'offer') {
      const pc = newPC();
      await pc.setRemoteDescription(d.sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      sendRtc({ kind: 'answer', sdp: pc.localDescription });
    } else if (d.kind === 'answer') {
      await r.pc?.setRemoteDescription(d.sdp);
    } else if (d.kind === 'ice') {
      await r.pc?.addIceCandidate(d.candidate).catch(() => {});
    }
  } catch (e) { console.warn('rtc', e); }
}

function leaveRoom() {
  const r = state.room; if (!r) return;
  clearInterval(r.timer); r.pc?.close(); r.stream?.getTracks().forEach(t => t.stop());
  state.room = null;
}

async function endRoom() {
  const r = state.room; if (!r || r.ended) return;
  r.ended = true;
  const c = r.call;
  clearInterval(r.timer); r.pc?.close(); r.stream?.getTracks().forEach(t => t.stop());
  $$('#cf input, #cf button, #end').forEach(x => x.disabled = true);
  await refreshMe();
  let money_line;
  if (c.kind === 'scheduled') {
    const paid = c.escrow_cents - c.refund_cents;
    money_line = c.you_are === 'client'
      ? `Paid <b>${money(paid)}</b>${c.refund_cents ? ` · <b>${money(c.refund_cents)}</b> refunded to your wallet` : ''}`
      : `You'll earn <b>${money(c.my_amount)}</b>${c.payout_cents ? `, released in ${state.meta.dispute_window_hours}h` : ''}`;
  } else {
    money_line = `${c.minutes_billed} min · ${c.you_are === 'client' ? 'Total charged' : 'You earned'} <b>${money(c.my_amount)}</b>`;
  }
  modal(`<h2>${STATUS[c.status] === 'Completed' ? 'Session complete' : 'Session ' + (STATUS[c.status] || 'ended').toLowerCase()}</h2><p class="muted">${esc(c.end_reason || '')}</p>
    <p>${money_line}</p>
    <div class="row" style="justify-content:center">${c.you_are === 'client' && c.started_at && !c.reviewed ? '<button class="btn primary" id="rv">Leave a review</button>' : ''}<button class="btn" id="done">Done</button></div>`);
  $('#done').onclick = () => { closeModal(); location.hash = c.you_are === 'client' ? '#/sessions' : '#/dashboard'; };
  $('#rv') && ($('#rv').onclick = () => reviewModal(c.id, () => location.hash = '#/sessions'));
}

// ---------- boot ----------
(async () => {
  state.meta = await api('/api/meta');
  if (!state.meta.currencies[state.cur]) state.cur = 'USD';
  applyLocale();
  $('#globe').onclick = settingsModal;
  await refreshMe();
  await syncPrefs();
  connectWS();
  window.addEventListener('hashchange', router);
  $('#menuBtn').onclick = () => $('#nav').classList.toggle('open');
  router();
})();
