'use strict';
/* SATURN live market-data server — zero dependencies, Node 18+.
   Serves the app and proxies real market data so API keys never reach the browser.
   Crypto  : Binance public API (no key)            -> BTCUSD, ETHUSD (USDT pairs)
   FX/Gold : Twelve Data (MARKET_DATA_API_KEY)      -> XAUUSD, EURUSD, ... (indices/oil depend on your plan) */
try { // minimal .env loader (does not override variables already set in the shell)
  for (const line of require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"#]*?)"?\s*(#.*)?$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch (e) { /* no .env file */ }
const http = require('http'), fs = require('fs'), path = require('path');
const Engine = require('./engine.js');
const PORT = +process.env.PORT || 3000;
const TD_KEY = process.env.MARKET_DATA_API_KEY || '';
const BINANCE = (process.env.BINANCE_BASE || 'https://api.binance.com').replace(/\/$/, '');
const TWELVE = (process.env.TWELVEDATA_BASE || 'https://api.twelvedata.com').replace(/\/$/, '');
const RPM = Math.max(1, +process.env.TWELVEDATA_RPM || 8);           // free plan = 8 requests/minute
const USE_BINANCE = process.env.DISABLE_BINANCE !== '1';
const DEFAULT_MAP = {
  BTCUSD: ['binance', 'BTCUSDT'], ETHUSD: ['binance', 'ETHUSDT'],
  XAUUSD: ['twelve', 'XAU/USD'], XAGUSD: ['twelve', 'XAG/USD'], EURUSD: ['twelve', 'EUR/USD'], GBPUSD: ['twelve', 'GBP/USD'],
  USDJPY: ['twelve', 'USD/JPY'], AUDUSD: ['twelve', 'AUD/USD'], NAS100: ['twelve', 'NDX'], US30: ['twelve', 'DJI'], SPX500: ['twelve', 'SPX'], USOIL: ['twelve', 'WTI/USD']
};
let MAP = DEFAULT_MAP;
try { if (process.env.SYMBOL_MAP) MAP = JSON.parse(process.env.SYMBOL_MAP); } catch (e) { console.error('SYMBOL_MAP is not valid JSON, using defaults'); }
const enabled = ([, [p]]) => (p === 'binance' && USE_BINANCE) || (p === 'twelve' && !!TD_KEY);
const ACTIVE_MAP = Object.fromEntries(Object.entries(MAP).filter(enabled));
const IV = { '1m': ['1m', '1min'], '5m': ['5m', '5min'], '15m': ['15m', '15min'], '30m': ['30m', '30min'], '1H': ['1h', '1h'], '4H': ['4h', '4h'], '1D': ['1d', '1day'] };
const TD_TTL = { '1m': 30e3, '5m': 60e3, '15m': 90e3, '30m': 120e3, '1H': 180e3, '4H': 300e3, '1D': 900e3 };
const scrub = s => String(s).split(TD_KEY || '\u0000').join('***');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, ms = 12000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'saturn/1.0', Accept: 'application/json' } });
    const txt = await r.text(); let j;
    try { j = JSON.parse(txt); } catch { throw new Error('upstream returned non-JSON (HTTP ' + r.status + ')'); }
    if (!r.ok) throw new Error((j && (j.msg || j.message)) || 'upstream HTTP ' + r.status);
    return j;
  } catch (e) { throw new Error(scrub(e.name === 'AbortError' ? 'upstream timeout' : e.message)); }
  finally { clearTimeout(t); }
}
/* cache with in-flight de-duplication; serves stale data if the provider errors */
const cache = new Map();
function cached(key, ttl, fn) {
  let e = cache.get(key); const now = Date.now();
  if (e && e.data && now - e.t < ttl) return Promise.resolve(e.data);
  if (e && e.p) return e.p;
  if (!e) { e = {}; cache.set(key, e); }
  e.p = fn().then(d => { e.data = d; e.t = Date.now(); return d; })
    .catch(err => { if (e.data) return e.data; throw err; })
    .finally(() => { e.p = null; });
  return e.p;
}
/* Twelve Data rate-limit queue */
let tdChain = Promise.resolve(), tdLast = 0;
function tdGet(url) {
  const run = async () => { const wait = Math.max(0, tdLast + 60000 / RPM - Date.now()); if (wait) await sleep(wait); tdLast = Date.now(); return getJSON(url); };
  const p = tdChain.then(run); tdChain = p.catch(() => {}); return p;
}
const clean = a => a.filter(c => c.t > 0 && c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0).sort((x, y) => x.t - y.t);
async function binanceCandles(sym, tf) {
  const j = await getJSON(`${BINANCE}/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=${IV[tf][0]}&limit=500`);
  if (!Array.isArray(j)) throw new Error('unexpected Binance response');
  return clean(j.map(k => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
}
async function tdCandles(sym, tf) {
  const j = await tdGet(`${TWELVE}/time_series?symbol=${encodeURIComponent(sym)}&interval=${IV[tf][1]}&outputsize=500&order=ASC&timezone=UTC&apikey=${encodeURIComponent(TD_KEY)}`);
  if (j.status === 'error' || !Array.isArray(j.values)) throw new Error(scrub(j.message || 'Twelve Data error'));
  return clean(j.values.map(v => ({ t: Date.parse(String(v.datetime).replace(' ', 'T') + 'Z'), o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: +(v.volume || 0) })));
}
const series = (sym, tf) => { const [p, s] = ACTIVE_MAP[sym]; return cached(sym + '|' + tf, p === 'binance' ? 3000 : TD_TTL[tf], () => (p === 'binance' ? binanceCandles(s, tf) : tdCandles(s, tf)).then(a => { if (!a.length) throw new Error('no candles returned'); return a; })); };
async function quotes() {
  const out = {}, bs = Object.entries(ACTIVE_MAP).filter(([, [p]]) => p === 'binance');
  if (bs.length) {
    try {
      const list = JSON.stringify(bs.map(([, [, s]]) => s));
      const arr = await cached('bq', 1500, () => getJSON(`${BINANCE}/api/v3/ticker/price?symbols=${encodeURIComponent(list)}`));
      const m = Object.fromEntries(arr.map(x => [x.symbol, +x.price]));
      bs.forEach(([k, [, s]]) => { if (m[s] > 0) out[k] = { price: m[s], t: Date.now(), src: 'binance' }; });
    } catch (e) { /* fall through to cached candles */ }
  }
  for (const k of Object.keys(ACTIVE_MAP)) {           // freshest cached candle for everything not covered above
    if (out[k]) continue; let best = null;
    for (const tf of Object.keys(IV)) { const e = cache.get(k + '|' + tf); if (e && e.data && e.data.length && (!best || e.t > best.t)) best = { t: e.t, price: e.data[e.data.length - 1].c }; }
    if (best) out[k] = { price: best.price, t: best.t, src: ACTIVE_MAP[k][0] === 'binance' ? 'binance' : 'twelvedata' };
  }
  return out;
}

/* price alerts: saved to alerts.json, checked every 15s, fired via Telegram — no browser needed.
   POST /api/alerts {sym, price, dir:'above'|'below'} · GET /api/alerts · DELETE /api/alerts?id=<id> */
const ALERTS_FILE = path.join(__dirname, 'alerts.json');
let alerts = [];
try {
  const j = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8'));
  if (Array.isArray(j)) alerts = j.filter(a => a && a.id && a.sym && isFinite(+a.price) && (a.dir === 'above' || a.dir === 'below'));
} catch (e) { /* no alerts file yet */ }
function saveAlerts() {
  try { const tmp = ALERTS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(alerts)); fs.renameSync(tmp, ALERTS_FILE); }
  catch (e) { console.error('alerts save failed:', e.message); }
}
const tgSend = async (tok, cid, text) => (await fetch('https://api.' + 'telegram.org/bot' + tok + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: cid, text }) })).json();
/* live prices for the watcher: Binance batch ticker + freshest 1m close for Twelve Data symbols
   (1m candles cache for 30s, so each alerted TD symbol costs at most 1 request of the RPM budget even with no browser polling) */
async function alertPrices(syms) {
  const out = {};
  try { const q = await quotes(); for (const s of syms) if (q[s] && q[s].price > 0) out[s] = q[s].price; } catch (e) { /* fall through to candles */ }
  for (const s of syms) {
    if (!ACTIVE_MAP[s] || ACTIVE_MAP[s][0] !== 'twelve') continue;
    try { const a = await series(s, '1m'); if (a.length) out[s] = a[a.length - 1].c; } catch (e) { /* keep any stale price from quotes() */ }
  }
  return out;
}
let alertBusy = false;
setInterval(async () => {
  if (alertBusy) return;
  const tok = process.env.TELEGRAM_BOT_TOKEN, cid = process.env.TELEGRAM_CHAT_ID;
  if (!tok || !cid) return;
  const pending = alerts.filter(a => !a.triggered && !(a.expires && Date.now() > a.expires));
  if (!pending.length) return;
  alertBusy = true;
  try {
    const prices = await alertPrices([...new Set(pending.map(a => a.sym))]);
    let changed = false;
    for (const a of pending) {
      const p = prices[a.sym];
      if (!(p > 0)) continue;
      if (a.dir === 'below' ? p <= +a.price : p >= +a.price) {
        const text = 'SATURN ALERT: ' + a.sym + (a.dir === 'below' ? ' dropped to ' : ' rose to ') + p + ' (target ' + a.price + ')';
        let ok = false, err = '';
        try { const tj = await tgSend(tok, cid, text); ok = !!tj.ok; if (!ok) err = tj.description || 'telegram error'; }
        catch (e) { err = scrub(e.message || 'send failed'); }
        if (ok) { a.triggered = Date.now(); changed = true; }
        else if (++a.fails >= 10) { a.triggered = Date.now(); a.error = String(err).slice(0, 120); changed = true; console.error('alert gave up after 10 send failures:', a.sym, err); }
        else console.error('alert send failed, will retry:', scrub(err));
      }
    }
    if (changed) saveAlerts();
  } catch (e) { console.error('alert loop error:', scrub(e.message || String(e))); }
  finally { alertBusy = false; }
}, 15000);

/* ---------- signals: 24/7 scanner, one Telegram alert per signal, full history (signals.json) ----------
   The scanner runs on the server, so alerts fire with no browser open and never repeat when you click a pair.
   Every signal is stored (open -> tp / sl / expired) whether or not you traded it. */
const SIG_ON = process.env.DISABLE_SIGNALS !== '1';
const SCAN_MS = Math.max(20, +process.env.SIGNAL_SCAN_SEC || 60) * 1000;
const STYLE_KEYS = Object.keys(Engine.STYLES);
const SCAN_STYLES = (process.env.SIGNAL_STYLES || STYLE_KEYS.join(',')).split(',').map(x => x.trim()).filter(x => Engine.STYLES[x]);
/* an open signal only closes when TP or SL is hit; the safety expiry is long (SIGNAL_TTL_HOURS=0 turns it off completely) */
const TTL_DEF = { scalp: 24, day: 72, swing: 336 }, CD_DEF = { scalp: 30, day: 120, swing: 480 };
const styleOf = s => (Engine.STYLES[s.style] ? s.style : 'day');
const ttlMs = s => { const e = process.env.SIGNAL_TTL_HOURS; if (e !== undefined && e !== '') { const h = +e; return h > 0 ? h * 3600000 : Infinity; } return (TTL_DEF[styleOf(s)] || 72) * 3600000; };
const cdMs = st => { const e = process.env.SIGNAL_COOLDOWN_MIN; if (e !== undefined && e !== '') return Math.max(0, +e || 0) * 60000; return (CD_DEF[st] || 120) * 60000; };
const MODE = Engine.MODES[process.env.SIGNAL_MODE] ? process.env.SIGNAL_MODE : 'balanced';
const MIN_SCORE = +process.env.SIGNAL_MIN_SCORE || Engine.MODES[MODE];
const SIGNALS_FILE = process.env.SIGNALS_FILE || path.join(__dirname, 'signals.json');
let signals = [];
try {
  const j = JSON.parse(fs.readFileSync(SIGNALS_FILE, 'utf8'));
  if (Array.isArray(j)) signals = j.filter(s => s && s.id && s.sym && (s.dir === 'Long' || s.dir === 'Short') && isFinite(+s.entry) && isFinite(+s.sl) && isFinite(+s.tp));
} catch (e) { /* no signals file yet */ }
function saveSignals() {
  try { const tmp = SIGNALS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(signals)); fs.renameSync(tmp, SIGNALS_FILE); }
  catch (e) { console.error('signals save failed:', e.message); }
}
const tgOn = () => !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
let tgState = { ok: null, err: '', last: 0 };
async function tgSendLogged(text) {
  if (!tgOn()) { tgState = { ok: false, err: 'Telegram not configured in .env', last: Date.now() }; return false; }
  try {
    const tj = await tgSend(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID, text);
    tgState = { ok: !!tj.ok, err: tj.ok ? '' : (tj.description || 'telegram error'), last: Date.now() };
    return !!tj.ok;
  } catch (e) { tgState = { ok: false, err: scrub(e.message || 'send failed'), last: Date.now() }; return false; }
}
const fp = n => (n >= 100 ? n.toFixed(2) : n >= 10 ? n.toFixed(3) : n >= 1 ? n.toFixed(4) : n.toFixed(5));
const styleTag = s => { const c = Engine.STYLES[styleOf(s)]; return c.label + ' · ' + c.tfs.trigger + '/' + c.tfs.structure + '/' + c.tfs.bias; };
const sigText = s => 'SATURN SIGNAL ' + s.grade + '\n' + (s.dir === 'Long' ? '🟢 LONG ' : '🔴 SHORT ') + s.sym + '\n' + styleTag(s) + '\nEntry: ' + fp(s.entry) + '\nSL: ' + fp(s.sl) + '\nTP: ' + fp(s.tp) + '  (RR 1:' + s.rr + ')\nScore: ' + s.score + '/100\n' + (s.reasons || []).slice(0, 4).map(r => '• ' + r).join('\n') + '\nNot advice. Verify the price with your broker.';
const resText = s => (s.status === 'tp' ? '✅ TP HIT ' : s.status === 'sl' ? '❌ SL HIT ' : '⏱ EXPIRED ') + s.sym + ' ' + s.dir + '\nResult: ' + (s.r > 0 ? '+' : '') + s.r + 'R';
const fxOpenNow = () => { const d = new Date(), dy = d.getUTCDay(), h = d.getUTCHours(); return dy === 6 ? false : dy === 0 ? h >= 22 : dy === 5 ? h < 22 : true; };

/* advance one open signal using the cached 15m candles (wicks count) plus the live price; both hit in one candle = SL (conservative) */
function stepSignal(s, price, candles) {
  const d = s.dir === 'Long' ? 1 : -1, risk = Math.abs(s.entry - s.sl) || 1, R = p => (p - s.entry) * d / risk;
  let hit = null, hp = null;
  const touch = (hi, lo) => {
    s.mfe = Math.max(s.mfe || 0, R(d > 0 ? hi : lo)); s.mae = Math.min(s.mae || 0, R(d > 0 ? lo : hi));
    const slHit = d > 0 ? lo <= s.sl : hi >= s.sl, tpHit = d > 0 ? hi >= s.tp : lo <= s.tp;
    if (slHit) { hit = 'sl'; hp = s.sl; } else if (tpHit) { hit = 'tp'; hp = s.tp; }
  };
  for (const c of candles || []) { if (c.t < s.created) continue; touch(c.h, c.l); if (hit) break; }
  if (!hit && price > 0) touch(price, price);
  if (!hit && Date.now() - s.created > ttlMs(s)) { hit = 'expired'; hp = price > 0 ? price : s.entry; }
  if (hit) { s.status = hit; s.exit = hp; s.closed = Date.now(); s.r = +R(hp).toFixed(2); }
}
async function flushNotifications() {
  if (!tgOn()) { tgState = { ok: false, err: 'Telegram not configured in .env', last: Date.now() }; return; }
  for (const s of signals.slice().reverse()) {
    if (!s.notified && (s.nfails || 0) < 5 && Date.now() - s.created < 6 * 3600000) {
      if (await tgSendLogged(sigText(s))) s.notified = true; else s.nfails = (s.nfails || 0) + 1;
      saveSignals();
    }
    if (s.status !== 'open' && s.notified && !s.resNotified && (s.rfails || 0) < 5) {
      if (await tgSendLogged(resText(s))) s.resNotified = true; else s.rfails = (s.rfails || 0) + 1;
      saveSignals();
    }
  }
}
let scanBusy = false, scanInfo = { last: 0, err: '', scanned: 0, pairs: {} };
const STALE = { '5m': 15, '15m': 15, '1H': 90, '4H': 300 };
async function lockScan() { const t = Date.now(); while (scanBusy) { if (Date.now() - t > 90000) throw new Error('scanner busy, try again in a moment'); await sleep(250); } scanBusy = true; }
/* evaluate one pair for one trading style (never signals on stale data) */
async function evalSignal(sym, style, q) {
  const cfg = Engine.STYLES[style], crypto = ACTIVE_MAP[sym][0] === 'binance', out = { sym, style, state: '', note: '' };
  if (!crypto && !fxOpenNow()) return Object.assign(out, { state: 'closed', note: 'market closed' });
  const price = q[sym] && q[sym].price; if (!(price > 0)) return Object.assign(out, { state: 'error', note: 'no live price' });
  const c = {};
  try { for (const tf of [cfg.tfs.trigger, cfg.tfs.structure, cfg.tfs.bias]) c[tf] = await series(sym, tf); }
  catch (e) { return Object.assign(out, { state: 'error', note: 'no candle data: ' + scrub(String(e.message || e)).slice(0, 80) }); }
  const fresh = cache.get(sym + '|' + cfg.tfs.trigger);
  if (!fresh || Date.now() - fresh.t > (STALE[cfg.tfs.trigger] || 15) * 60000) return Object.assign(out, { state: 'error', note: 'candles are stale, skipped' });
  const ev = Engine.evaluate({ sym, price, candles: c, crypto, now: Date.now(), minScore: MIN_SCORE, mode: MODE, style });
  return Object.assign(out, { ev, price, state: ev.direction === 'No Setup' ? 'none' : 'signal' });
}
/* every signal is stored immediately and is never deleted (history is permanent) */
function openSignal(r, source) {
  const ev = r.ev, s = { id: 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), sym: r.sym, style: r.style, tfs: ev.tfs, dir: ev.direction, entry: r.price, sl: ev.sl, tp: ev.tp, rr: +ev.rr.toFixed(2), score: ev.score, grade: ev.grade, reasons: ev.reasons.slice(0, 6), source: source || 'auto', created: Date.now(), status: 'open', taken: null, notified: false, nfails: 0, mfe: 0, mae: 0 };
  signals.unshift(s); saveSignals(); return s;
}
async function stepOpenSignals(q) {
  let changed = false;
  for (const sym of new Set(signals.filter(s => s.status === 'open').map(s => s.sym))) if (ACTIVE_MAP[sym]) await series(sym, '15m').catch(() => {});
  for (const s of signals) {
    if (s.status !== 'open') continue;
    const e = cache.get(s.sym + '|15m'), before = s.status;
    stepSignal(s, q[s.sym] && q[s.sym].price, e && e.data); if (s.status !== before) changed = true;
  }
  if (changed) saveSignals();
}
const pairOrder = () => Object.keys(ACTIVE_MAP).sort((a, b) => (ACTIVE_MAP[a][0] === 'binance' ? 0 : 1) - (ACTIVE_MAP[b][0] === 'binance' ? 0 : 1));
async function scanSignals() {
  if (scanBusy || !SIG_ON) return; scanBusy = true;
  try {
    const q = await quotes(); let scanned = 0;
    await stepOpenSignals(q);
    const pairs = {}; scanInfo.pairs = pairs;
    for (const style of SCAN_STYLES) for (const sym of pairOrder()) {
      const key = sym + ' · ' + Engine.STYLES[style].label;
      if (signals.some(s => s.sym === sym && styleOf(s) === style && s.status === 'open')) { pairs[key] = 'has an open signal'; continue; }
      const last = signals.filter(s => s.sym === sym && styleOf(s) === style && s.closed).sort((a, b) => b.closed - a.closed)[0];
      if (last && Date.now() - last.closed < cdMs(style)) { pairs[key] = 'cooldown after last signal'; continue; }
      const r = await evalSignal(sym, style, q);
      if (r.state === 'signal') { openSignal(r); pairs[key] = 'SIGNAL ' + r.ev.direction; scanned++; }
      else if (r.state === 'none') { pairs[key] = 'no setup: score ' + r.ev.score + '/100 (' + ((r.ev.blockers || []).slice(0, 2).join('; ') || 'no clear setup') + ')'; scanned++; }
      else pairs[key] = r.note;
    }
    scanInfo.scanned = scanned; scanInfo.err = '';
    await flushNotifications();
  } catch (e) { scanInfo.err = scrub(e.message || String(e)); console.error('signal scan error:', scanInfo.err); }
  finally { scanBusy = false; scanInfo.last = Date.now(); }
}
if (SIG_ON) { setInterval(scanSignals, SCAN_MS); setTimeout(scanSignals, 4000); }

/* http */
const hits = new Map();
const limited = ip => { const n = Date.now(), h = hits.get(ip); if (!h || n > h.r) { hits.set(ip, { n: 1, r: n + 60000 }); return false; } return ++h.n > 400; };
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (n > v.r) hits.delete(k); }, 60000).unref();
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const INDEX = path.join(__dirname, 'public', 'index.html');
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress || '?';
    if (req.method === 'POST' && u.pathname === '/api/signals/mark') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1024) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}'), sg = signals.find(x => x.id === String(b.id));
      if (!sg) return send(res, 404, { error: 'signal not found' });
      sg.taken = b.taken === true ? true : b.taken === false ? false : null;
      saveSignals();
      return send(res, 200, { ok: true, signal: sg });
    }
    if (req.method === 'POST' && u.pathname === '/api/scan') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1024) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}');
      if (Date.now() - (global.__scanAt || 0) < 3000) return send(res, 429, { error: 'wait a moment before scanning again' });
      global.__scanAt = Date.now();
      const styles = !b.style || b.style === 'all' ? STYLE_KEYS : [String(b.style)];
      if (!styles.every(x => Engine.STYLES[x])) return send(res, 400, { error: 'unknown style' });
      const syms = b.all ? pairOrder() : [String(b.sym || '')];
      if (!syms.every(x => ACTIVE_MAP[x])) return send(res, 400, { error: 'symbol not available' });
      try { await lockScan(); } catch (e) { return send(res, 503, { error: e.message }); }
      const t0 = Date.now(), results = []; let partial = false;
      try {
        const q = await quotes(); await stepOpenSignals(q);
        outer: for (const sym of syms) for (const style of styles) {
          if (Date.now() - t0 > 45000) { partial = true; break outer; }
          const r = await evalSignal(sym, style, q), row = { sym, style, label: Engine.STYLES[style].label, state: r.state, note: r.note || '' };
          if (r.ev) Object.assign(row, { direction: r.ev.direction, score: r.ev.score, grade: r.ev.grade, entry: r.price, sl: r.ev.sl, tp: r.ev.tp, rr: r.ev.rr, reasons: r.ev.reasons, blockers: r.ev.blockers, lean: r.ev.lean, levels: r.ev.levels, scores: r.ev.scores });
          const open = signals.find(s => s.sym === sym && styleOf(s) === style && s.status === 'open');
          if (open) { row.state = 'open'; row.id = open.id; row.open = { dir: open.dir, entry: open.entry, sl: open.sl, tp: open.tp }; row.note = 'already has an open signal'; }
          else if (r.state === 'signal') { const sg = openSignal(r, 'scan'); row.id = sg.id; row.created = true; }
          results.push(row);
        }
        if (results.some(x => x.created)) await flushNotifications();
      } catch (e) { return send(res, 502, { error: scrub(e.message || 'scan failed') }); }
      finally { scanBusy = false; scanInfo.last = Date.now(); }
      return send(res, 200, { results, partial, now: Date.now() });
    }
    if (req.method === 'POST' && u.pathname === '/api/telegram/test') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      if (Date.now() - (global.__tgTest || 0) < 10000) return send(res, 429, { error: 'wait a few seconds' });
      global.__tgTest = Date.now();
      const ok = await tgSendLogged('SATURN test message: Telegram alerts are working.');
      return send(res, 200, { ok, error: ok ? '' : tgState.err });
    }
    if (req.method === 'POST' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2048) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}');
      const sym = String(b.sym || '').toUpperCase(), price = +b.price, dir = b.dir === 'below' ? 'below' : 'above';
      if (!ACTIVE_MAP[sym]) return send(res, 400, { error: 'symbol not available: ' + sym.slice(0, 12) });
      if (!(price > 0)) return send(res, 400, { error: 'bad price' });
      const expires = +b.expires > Date.now() ? +b.expires : 0;
      const a = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), sym, price, dir, created: Date.now(), fails: 0, expires };
      alerts.push(a); saveAlerts();
      return send(res, 200, { ok: true, alert: a });
    }
    if (req.method === 'GET' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      return send(res, 200, { alerts });
    }
    if (req.method === 'DELETE' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      const id = u.searchParams.get('id');
      const n = alerts.length;
      alerts = alerts.filter(a => a.id !== id);
      if (alerts.length === n) return send(res, 404, { error: 'alert not found' });
      saveAlerts();
      return send(res, 200, { ok: true });
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
    if (u.pathname === '/' || u.pathname === '/index.html') { const h = fs.readFileSync(INDEX); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' }); return res.end(h); }
    if (u.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('ok'); }
    if (u.pathname === '/engine.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }); return res.end(fs.readFileSync(path.join(__dirname, 'engine.js'))); }
    if (!u.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (limited(ip)) return send(res, 429, { error: 'rate limit' });
    if (u.pathname === '/api/health') return send(res, 200, { live: true, providers: { binance: USE_BINANCE, twelvedata: !!TD_KEY }, symbols: Object.keys(ACTIVE_MAP), rpm: RPM, signalMode: MODE, minScore: MIN_SCORE, styles: STYLE_KEYS });
    if (u.pathname === '/api/quotes') return send(res, 200, { quotes: await quotes(), t: Date.now() });
    if (u.pathname === '/api/signals') {
      const lim = Math.min(20000, Math.max(1, parseInt(u.searchParams.get('limit')) || 5000));
      return send(res, 200, { signals: signals.slice(0, lim), scan: { on: SIG_ON, last: scanInfo.last, everySec: SCAN_MS / 1000, err: scanInfo.err, telegram: tgOn(), tgOk: tgState.ok, tgErr: tgState.err, minScore: MIN_SCORE, mode: MODE, styles: SCAN_STYLES, pairs: scanInfo.pairs }, now: Date.now() });
    }
    if (u.pathname === '/api/candles') {
      const sym = u.searchParams.get('symbol'), tf = u.searchParams.get('tf') || '1H', limit = Math.min(500, Math.max(1, parseInt(u.searchParams.get('limit')) || 320));
      if (!ACTIVE_MAP[sym]) return send(res, 404, { error: 'symbol not available: ' + String(sym).slice(0, 12) });
      if (!IV[tf]) return send(res, 400, { error: 'bad timeframe' });
      const all = await series(sym, tf), e = cache.get(sym + '|' + tf);
      return send(res, 200, { symbol: sym, tf, provider: ACTIVE_MAP[sym][0], fetchedAt: e ? e.t : Date.now(), candles: all.slice(-limit) });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 502, { error: scrub(e.message || 'upstream error') }); }
}).listen(PORT, () => {
  console.log(`SATURN live server on http://localhost:${PORT}`);
  console.log('  Binance  :', USE_BINANCE ? 'on (' + BINANCE + ')' : 'off');
  console.log('  TwelveData:', TD_KEY ? `on (${RPM} req/min)` : 'off (set MARKET_DATA_API_KEY for gold/forex/indices)');
  console.log('  Symbols  :', Object.keys(ACTIVE_MAP).join(', ') || 'none');
  console.log('  Signals  :', SIG_ON ? 'scanner on (' + MODE + ' mode, styles ' + SCAN_STYLES.join('/') + ', every ' + SCAN_MS / 1000 + 's, min score ' + MIN_SCORE + ', Telegram ' + (tgOn() ? 'on' : 'off') + ')' : 'off', '|', signals.length, 'stored');
  console.log('  Alerts   :', alerts.filter(a => !a.triggered).length, 'pending,', alerts.length, 'total (15s Telegram watcher)');
});
