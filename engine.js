'use strict';
/* SATURN signal engine — pure functions, no dependencies.
   Loaded by server.js (Node, 24/7 scanner) AND by the browser (window.Engine, trade panel),
   so the chart and Telegram always agree on what a "signal" is.

   A signal needs confluence across 4H (bias), 1H (structure), 15m (trigger), plus momentum,
   extension, volatility, session and room-to-target checks. Any hard blocker = No Setup.
   This is rules-based analysis, not a prediction: judge it by the signal history, not by the score. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  const MIN_SCORE = 70;
  /* modes: strict = highest quality / fewest signals; balanced (default); active = more signals, lower quality */
  const MODES = { strict: 70, balanced: 64, active: 58 };
  /* trading styles: each uses a different timeframe triple (bias / structure / trigger), target multiple and rules */
  const STYLES = {
    scalp: { label: 'Scalping', tfs: { bias: '1H', structure: '15m', trigger: '5m' }, tpR: 1.5, session: true, needTrigger: true, off: 4 },
    day: { label: 'Day trading', tfs: { bias: '4H', structure: '1H', trigger: '15m' }, tpR: 2, session: true, needTrigger: false, off: 0 },
    swing: { label: 'Swing', tfs: { bias: '1D', structure: '4H', trigger: '1H' }, tpR: 2.5, session: false, needTrigger: false, off: -2 }
  };
  const sgn = x => (x > 0 ? 1 : x < 0 ? -1 : 0);

  function ema(a, n) { const k = 2 / (n + 1), o = []; let e = a[0]; for (let i = 0; i < a.length; i++) { e = i ? a[i] * k + e * (1 - k) : a[i]; o.push(e); } return o; }
  function rsi(c, n = 14) {
    const o = new Array(c.length).fill(null); if (c.length <= n) return o;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; d >= 0 ? g += d : l -= d; }
    g /= n; l /= n; o[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
    return o;
  }
  function atr(cs, n = 14) {
    const tr = cs.map((c, i) => i ? Math.max(c.h - c.l, Math.abs(c.h - cs[i - 1].c), Math.abs(c.l - cs[i - 1].c)) : c.h - c.l), o = [];
    let a = tr.slice(0, n).reduce((x, y) => x + y, 0) / n;
    tr.forEach((v, i) => { if (i < n - 1) o.push(null); else if (i === n - 1) o.push(a); else { a = (a * (n - 1) + v) / n; o.push(a); } });
    return o;
  }
  function pivots(cs, w = 3) {
    const hi = [], lo = [];
    for (let i = w; i < cs.length - w; i++) {
      let h = true, l = true;
      for (let j = 1; j <= w; j++) {
        if (cs[i].h <= cs[i - j].h || cs[i].h < cs[i + j].h) h = false;
        if (cs[i].l >= cs[i - j].l || cs[i].l > cs[i + j].l) l = false;
      }
      if (h) hi.push({ i, p: cs[i].h }); if (l) lo.push({ i, p: cs[i].l });
    }
    return { hi, lo };
  }
  function structureDir(pv) {
    const hi = pv.hi.slice(-2), lo = pv.lo.slice(-2);
    if (hi.length < 2 || lo.length < 2) return 0;
    const hh = hi[1].p > hi[0].p, hl = lo[1].p > lo[0].p;
    return hh && hl ? 1 : (!hh && !hl ? -1 : 0);
  }
  function state(cs) {
    const cl = cs.map(c => c.c), n = cl.length - 1, e20 = ema(cl, 20), e50 = ema(cl, 50), at = atr(cs), rs = rsi(cl);
    const seg = at.slice(-80, -1).filter(x => x != null), avg = seg.length ? seg.reduce((a, b) => a + b, 0) / seg.length : at[n];
    const pv = pivots(cs.slice(-160), 3);
    return { cs, n, close: cl[n], e20: e20[n], e50: e50[n], slope: e20[n] - e20[Math.max(0, n - 5)], rsi: rs[n], atr: at[n], atrRatio: avg ? at[n] / avg : 1, pv, st: structureDir(pv) };
  }

  /* SL beyond the nearest meaningful 1H swing (+ATR buffer), TP at 2R or just before the next opposing level */
  function levelsFor(d, price, h1, h4, tpR) {
    tpR = tpR || 2; const a = h1.atr;
    const swings = (d > 0 ? h1.pv.lo : h1.pv.hi).map(x => x.p).filter(p => d > 0 ? p < price : p > price).sort((x, y) => d > 0 ? y - x : x - y);
    let anchor = swings.find(p => Math.abs(price - p) >= 0.8 * a);
    let sl = anchor != null ? anchor - d * 0.25 * a : price - d * 1.5 * a;
    let risk = Math.abs(price - sl);
    if (risk < 1.0 * a) { sl = price - d * 1.0 * a; risk = a; }
    if (risk > 3.0 * a) { sl = price - d * 2.0 * a; risk = 2 * a; }
    const opp = [].concat(d > 0 ? h1.pv.hi : h1.pv.lo, d > 0 ? h4.pv.hi : h4.pv.lo).map(x => x.p)
      .filter(p => d > 0 ? p > price + 0.3 * a : p < price - 0.3 * a).sort((x, y) => d > 0 ? x - y : y - x);
    /* levels closer than 1.3R are treated as minor (a trend often runs through them): aim at the first level that is at least 1.3R away */
    const minD = 1.3 * risk, far = opp.filter(p => Math.abs(p - price) >= minD), target = far.length ? far[0] : null;
    const near = opp.length && Math.abs(opp[0] - price) < minD ? Math.abs(opp[0] - price) / risk : null;
    const room = target != null ? Math.abs(target - price) / risk : 99;
    let tp, rr;
    if (room >= tpR) { tp = price + d * tpR * risk; rr = tpR; }
    else { tp = target - d * 0.1 * a; rr = Math.abs(tp - price) / risk; }
    return { sl, tp, rr, risk, room, near };
  }

  function scoreDir(d, ctx) {
    const { h4, h1, m, price, crypto, hour, cfg } = ctx, why = [], block = [];
    const TB = cfg.tfs.bias, TS = cfg.tfs.structure, TT = cfg.tfs.trigger;
    const word = d > 0 ? 'up' : 'down';
    let p4 = 0; if (sgn(h4.e20 - h4.e50) === d) p4 += 10; if (sgn(price - h4.e50) === d) p4 += 5; if (h4.st === d) p4 += 10;
    let counter = false; if (sgn(h4.e20 - h4.e50) === -d) { if (ctx.mode === 'strict') block.push(TB + ' trend is against the trade'); else { counter = true; why.push('counter-' + TB + '-trend move (needs a higher score)'); } } else if (p4 >= 15) why.push(TB + ' trend ' + word + ' (' + p4 + '/25)');
    let p1 = 0; if (sgn(h1.e20 - h1.e50) === d) p1 += 8; if (h1.st === d) p1 += 8; if (sgn(h1.slope) === d) p1 += 4;
    if (sgn(h1.e20 - h1.e50) === -d) block.push(TS + ' trend is against the trade'); else if (p1 >= 12) why.push(TS + ' structure ' + word + ' (' + p1 + '/20)');
    let p15 = 0; if (sgn(m.e20 - m.e50) === d) p15 += 6;
    const n = m.n, last = m.cs[n], look = m.cs.slice(Math.max(0, n - 12), n - 1);
    const brk = look.length >= 6 && (d > 0 ? last.c > Math.max(...look.map(c => c.h)) : last.c < Math.min(...look.map(c => c.l)));
    const resume = d > 0 ? (last.c > last.o && last.c > m.e20) : (last.c < last.o && last.c < m.e20);
    if (brk) { p15 += 8; why.push(TT + ' break of recent range'); } else if (resume) { p15 += 6; why.push(TT + ' momentum candle resumes trend'); }
    if (d > 0 ? (m.rsi >= 50 && m.rsi <= 72) : (m.rsi <= 50 && m.rsi >= 28)) p15 += 6;
    let pm = 0; const r1 = h1.rsi;
    if (d > 0) { if (r1 >= 50 && r1 <= 68) pm = 10; else if ((r1 >= 45 && r1 < 50) || (r1 > 68 && r1 <= 72)) pm = 5; else if (r1 > 72) block.push(TS + ' RSI overbought (' + r1.toFixed(0) + '), chasing'); }
    else { if (r1 <= 50 && r1 >= 32) pm = 10; else if ((r1 > 50 && r1 <= 55) || (r1 < 32 && r1 >= 28)) pm = 5; else if (r1 < 28) block.push(TS + ' RSI oversold (' + r1.toFixed(0) + '), chasing'); }
    if (pm >= 10) why.push(TS + ' momentum healthy (RSI ' + r1.toFixed(0) + ')');
    let pe = 0; const dist = Math.abs(price - h1.e20) / h1.atr;
    if (dist <= 1) { pe = 10; why.push('price near ' + TS + ' EMA20 (good entry zone)'); } else if (dist <= 1.8) pe = 6; else if (dist <= 2.5) pe = 2; else block.push('price stretched ' + dist.toFixed(1) + ' ATR from ' + TS + ' EMA20');
    let pv = 0; const vr = h1.atrRatio;
    if (vr < 0.55) block.push('volatility too low (dead market)'); else if (vr > 2.4) block.push('volatility spike (news-level)'); else if (vr >= 0.7 && vr <= 1.8) pv = 5; else pv = 2;
    let ps = 0;
    if (crypto || !cfg.session) ps = 5; else if (hour >= 6 && hour <= 20) ps = 5; else block.push('outside London / New York hours');
    if (cfg.needTrigger && !brk && !resume) block.push('no ' + TT + ' trigger candle yet');
    const lv = levelsFor(d, price, h1, h4, cfg.tpR); let pr = 0;
    if (lv.rr >= Math.min(2, cfg.tpR)) { pr = 5; why.push('clear path to ' + (+lv.rr.toFixed(1)) + 'R target'); } else if (lv.rr >= 1.5) pr = 3; else if (lv.rr >= 1.2) { pr = 1; why.push('limited room (' + lv.rr.toFixed(1) + 'R to next level)'); } else block.push('next level only ' + lv.rr.toFixed(1) + 'R away');
    if (lv.near != null) { pr = Math.max(0, pr - 2); why.push('minor level ' + lv.near.toFixed(1) + 'R away may slow price'); }
    const score = p4 + p1 + p15 + pm + pe + pv + ps + pr;
    return { score, why, block, lv, counter };
  }

  /* ===== MSNR + Alchemist model =====
     Levels come from candle BODIES (closes), never wicks:
       A-level = resistance at a line-chart (close) peak, V-level = support at a close valley,
       gap level = same-colour candles that do not share a price, flip level = a level a body closed through (role reversal).
     A level is FRESH until a wick touches it; a body close through it makes it fresh again (as a flipped level).
     Trade = storyline (higher-TF structure) + fresh level in that direction + lower-TF rejection (sweep / engulf / pin),
     stop beyond the sweep, target = next fresh level, and a fresh level closer than the minimum R:R blocks the trade. */
  const TFMS = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1H': 36e5, '4H': 144e5, '1D': 864e5 };
  const FLOOR = { scalp: 1.3, day: 1.6, swing: 2 }, CAP = { scalp: 2.2, day: 3, swing: 4 };
  function closeSwings(cs) {
    const out = [];
    for (let i = 2; i < cs.length - 2; i++) {
      const c = cs[i].c;
      if (c > cs[i - 1].c && c > cs[i - 2].c && c >= cs[i + 1].c && c >= cs[i + 2].c) out.push({ p: c, i, type: 'A', kind: 'A-level' });
      else if (c < cs[i - 1].c && c < cs[i - 2].c && c <= cs[i + 1].c && c <= cs[i + 2].c) out.push({ p: c, i, type: 'V', kind: 'V-level' });
    }
    return out;
  }
  function msLevels(cs, a) {
    const n = cs.length, raw = closeSwings(cs);
    for (let i = 1; i < n; i++) {
      const p = cs[i - 1], q = cs[i];
      if ((p.c >= p.o) === (q.c >= q.o) && Math.abs(q.o - p.c) >= 0.15 * a) raw.push({ p: p.c, i, type: q.c >= q.o ? 'V' : 'A', kind: 'gap level' });
    }
    const lv = raw.map(L => {
      let type = L.type, touched = false, flipped = false;
      for (let k = L.i + 2; k < n; k++) {
        const c = cs[k];
        if (type === 'A') { if (c.c > L.p + 0.1 * a) { type = 'V'; touched = false; flipped = true; } else if (c.h >= L.p) touched = true; }
        else { if (c.c < L.p - 0.1 * a) { type = 'A'; touched = false; flipped = true; } else if (c.l <= L.p) touched = true; }
      }
      return { p: L.p, i: L.i, type, fresh: !touched, kind: flipped ? 'flip level' : L.kind };
    }).sort((x, y) => x.p - y.p);
    const out = [];
    for (const x of lv) {
      const l = out[out.length - 1];
      if (l && Math.abs(x.p - l.p) < 0.25 * a) { if ((x.fresh && !l.fresh) || (x.fresh === l.fresh && x.i > l.i)) out[out.length - 1] = x; } else out.push(x);
    }
    return out;
  }
  function storyline(cs) {
    const sw = closeSwings(cs), A = sw.filter(x => x.type === 'A'), V = sw.filter(x => x.type === 'V'), n = cs.length - 1, c = cs[n].c;
    const e = ema(cs.map(x => x.c), 50); let dir = 0, strong = false;
    if (A.length >= 2 && V.length >= 2) {
      const [a1, a2] = A.slice(-2), [v1, v2] = V.slice(-2);
      if (a2.p > a1.p && v2.p > v1.p) { dir = 1; strong = true; } else if (a2.p < a1.p && v2.p < v1.p) { dir = -1; strong = true; }
    }
    const la = A[A.length - 1], lv = V[V.length - 1];
    if (la && c > la.p) { dir = 1; strong = true; } else if (lv && c < lv.p) { dir = -1; strong = true; }
    if (!dir) { const sl = e[n] - e[Math.max(0, n - 8)]; dir = c > e[n] && sl > 0 ? 1 : c < e[n] && sl < 0 ? -1 : 0; strong = false; }
    return { dir, strong };
  }
  function sessionOk(sym, h) {
    if (/BTC|ETH/.test(sym)) return true;
    if (/NAS|US30|SPX|QQQ|NDX/.test(sym)) return h >= 13 && h < 21;
    return h >= 7 && h < 20;
  }
  function msDir(d, x) {
    const name = d > 0 ? 'Long' : 'Short', a = x.a, p = x.price, tc = x.tr, n = tc.length, cfg = x.cfg;
    const base = { score: 0, why: [], block: [], lv: null };
    const sOk = x.story.dir === d, sp = sOk ? (x.story.strong ? 30 : 15) : 0;
    const sWhy = sOk ? ['Storyline (' + cfg.tfs.bias + ') ' + (d > 0 ? 'bullish' : 'bearish') + (x.story.strong ? ': body closes confirm the structure' : ': weak trend only')] : [];
    const sBlock = sOk ? [] : ['Storyline (' + cfg.tfs.bias + ') ' + (x.story.dir ? (x.story.dir > 0 ? 'bullish' : 'bearish') : 'neutral') + ' - a ' + name + ' would be against it'];
    const want = d > 0 ? 'V' : 'A', opp = d > 0 ? 'A' : 'V';
    const cand = x.levels.filter(L => L.type === want && (d > 0 ? (L.p <= p + 0.2 * a && L.p >= p - 1.2 * a) : (L.p >= p - 0.2 * a && L.p <= p + 1.2 * a)));
    const recent = tc.slice(-4);
    let best = null;
    for (const L of cand) {
      const block = sBlock.slice(), why = sWhy.slice(); let sc = sp;
      const touchedNow = d > 0 ? Math.min(...recent.map(k => k.l)) <= L.p + 0.25 * a : Math.max(...recent.map(k => k.h)) >= L.p - 0.25 * a;
      /* first revisit only: no touch of the level between the last structure candle and the recent 4 trigger candles */
      const earlier = tc.slice(Math.max(0, x.sinceIdx), Math.max(0, n - 4)).some(k => d > 0 ? k.l <= L.p : k.h >= L.p);
      if (!L.fresh || earlier) block.push('level ' + nf(L.p) + ' was already tested (not fresh)');
      else { sc += 15; why.push('Fresh ' + L.kind + (L.htf ? ' with ' + cfg.tfs.bias + ' confluence' : '') + ' at ' + nf(L.p)); if (L.kind === 'flip level') sc += 5; else if (L.kind === 'gap level') sc += 3; if (L.htf) sc += 10; }
      if (!touchedNow) block.push('price has not reached ' + nf(L.p) + ' yet');
      let conf = 0, cw = [];
      let sweepExt = null;
      for (const k of recent) if (d > 0 ? (k.l < L.p && k.c > L.p) : (k.h > L.p && k.c < L.p)) { sweepExt = d > 0 ? Math.min(sweepExt === null ? 1e18 : sweepExt, k.l) : Math.max(sweepExt === null ? -1e18 : sweepExt, k.h); }
      const live = d > 0 ? p > L.p : p < L.p;
      if (sweepExt !== null && live) { conf += 15; cw.push('liquidity sweep of ' + nf(L.p) + ' then closed back ' + (d > 0 ? 'above' : 'below')); }
      for (let j = n - 3; j < n; j++) {
        if (j < 1) continue; const k = tc[j], q = tc[j - 1];
        const eng = d > 0 ? (k.c > k.o && q.c < q.o && k.c >= q.o && k.o <= q.c && k.l <= L.p + 0.25 * a) : (k.c < k.o && q.c > q.o && k.c <= q.o && k.o >= q.c && k.h >= L.p - 0.25 * a);
        if (eng) { conf += 10; cw.push((d > 0 ? 'bullish' : 'bearish') + ' engulfing at the level'); break; }
      }
      if (!cw.length) for (const k of recent) {
        const body = Math.abs(k.c - k.o) || 1e-9, rng = k.h - k.l || 1e-9, wick = d > 0 ? Math.min(k.o, k.c) - k.l : k.h - Math.max(k.o, k.c);
        if (wick >= 1.5 * body && wick >= 0.4 * rng && (d > 0 ? k.l <= L.p + 0.2 * a && k.c > L.p : k.h >= L.p - 0.2 * a && k.c < L.p)) { conf += 8; cw.push('rejection wick at the level'); break; }
      }
      if (!cw.length) block.push('no rejection yet at ' + nf(L.p) + ' (waiting for sweep / engulfing)');
      sc += Math.min(25, conf); why.push(...cw);
      const ext = d > 0 ? Math.min(L.p, sweepExt === null ? L.p : sweepExt, ...recent.map(k => k.l)) : Math.max(L.p, sweepExt === null ? L.p : sweepExt, ...recent.map(k => k.h));
      let sl = d > 0 ? ext - 0.2 * a : ext + 0.2 * a, risk = Math.abs(p - sl);
      if (risk < 0.4 * a) { risk = 0.4 * a; sl = d > 0 ? p - risk : p + risk; }
      if (risk > 2 * a) block.push('stop would be ' + (risk / a).toFixed(1) + ' ATR wide: price already left the level');
      const t = x.levels.filter(M => M.type === opp && M.fresh && (d > 0 ? M.p > p : M.p < p)).sort((u, v) => d > 0 ? u.p - v.p : v.p - u.p)[0];
      let tp, rr;
      if (t) { tp = d > 0 ? t.p - 0.1 * a : t.p + 0.1 * a; rr = Math.abs(tp - p) / risk; if (rr < x.floor) block.push('fresh ' + (d > 0 ? 'resistance' : 'support') + ' at ' + nf(t.p) + ' is only ' + rr.toFixed(1) + 'R away'); if (rr > x.cap) { rr = x.cap; tp = d > 0 ? p + rr * risk : p - rr * risk; } }
      else { rr = cfg.tpR; tp = d > 0 ? p + rr * risk : p - rr * risk; }
      if (rr >= x.floor) { sc += 5 + Math.min(5, (rr - x.floor) * 5); why.push('Target ' + nf(tp) + ' (' + rr.toFixed(1) + 'R)' + (t ? ' before the next fresh level' : '')); }
      if (x.session) sc += 5; else if (cfg.session) block.push('outside the best trading session for this market');
      const cur = { score: Math.round(Math.min(100, sc)), why, block, lv: { sl, tp, rr: +rr.toFixed(2) } };
      if (!best || (cur.block.length < best.block.length) || (cur.block.length === best.block.length && cur.score > best.score)) best = cur;
    }
    if (best) return best;
    const b = sBlock.slice(); b.push('no fresh ' + (d > 0 ? 'V-level / support' : 'A-level / resistance') + ' near price to trade from');
    return { score: Math.round(sp * 0.6), why: sWhy, block: b, lv: { sl: d > 0 ? p - 1.2 * a : p + 1.2 * a, tp: d > 0 ? p + cfg.tpR * 1.2 * a : p - cfg.tpR * 1.2 * a, rr: cfg.tpR } };
  }
  function nf(v) { return Math.abs(v) >= 100 ? v.toFixed(2) : v.toFixed(4); }
  function evaluate(o) {
    const none = (blockers, extra) => Object.assign({ direction: 'No Setup', score: 0, grade: '', reasons: [], blockers, lean: 'neutral', scores: { long: 0, short: 0 }, pending: true }, extra || {});
    const c = o.candles || {}, cut = cs => (cs && cs.length > 1 ? cs.slice(0, -1) : cs);
    const style = STYLES[o.style] ? o.style : 'day', cfg = STYLES[style];
    const tr = cut(c[cfg.tfs.trigger]), st = cut(c[cfg.tfs.structure]), bi = cut(c[cfg.tfs.bias]);
    if (!tr || !st || !bi || tr.length < 30 || st.length < 50 || bi.length < 50) return none(['Loading candles…']);
    const price = +o.price; if (!(price > 0)) return none(['No live price']);
    const aS = atr(st).pop(), aB = atr(bi).pop(); if (!(aS > 0) || !(aB > 0)) return none(['Not enough history for ATR']);
    const mode = MODES[o.mode] ? o.mode : 'balanced';
    const lS = msLevels(st.slice(-300), aS), lB = msLevels(bi.slice(-300), aB);
    const levels = lS.map(L => Object.assign({}, L, { htf: lB.some(B => B.fresh && B.type === L.type && Math.abs(B.p - L.p) < 0.3 * aS) }));
    for (const B of lB) if (!levels.some(L => Math.abs(L.p - B.p) < 0.25 * aS)) levels.push(Object.assign({}, B, { htf: true }));
    const stEnd = st[st.length - 1].t + (TFMS[cfg.tfs.structure] || 36e5), sinceIdx = tr.findIndex(k => k.t >= stEnd);
    const hour = new Date(o.now || Date.now()).getUTCHours();
    const x = { cfg, price, a: aS, tr, levels, story: storyline(bi), sinceIdx: sinceIdx < 0 ? tr.length : sinceIdx, floor: FLOOR[style], cap: CAP[style], session: sessionOk(String(o.sym || ''), hour) };
    const L = msDir(1, x), S = msDir(-1, x);
    const min = o.minScore ? o.minScore + cfg.off : MODES[mode] + cfg.off;
    const okL = L.block.length === 0 && L.score >= min, okS = S.block.length === 0 && S.score >= min;
    const pick = okL && okS ? (L.score >= S.score ? 1 : -1) : okL ? 1 : okS ? -1 : (L.score >= S.score ? 1 : -1), r = pick > 0 ? L : S, ok = pick > 0 ? okL : okS;
    const blockers = r.block.slice(); if (!ok && r.score < min && !blockers.length) blockers.push('score ' + r.score + '/100, needs ' + min);
    const out = {
      direction: ok ? (pick > 0 ? 'Long' : 'Short') : 'No Setup', score: r.score, grade: ok ? (r.score >= 82 ? 'A' : r.score >= 72 ? 'B' : 'C') : '',
      entry: price, atr: aS, tf: cfg.tfs.structure, reasons: r.why, blockers: ok ? [] : blockers,
      lean: x.story.dir > 0 ? 'bullish' : x.story.dir < 0 ? 'bearish' : 'neutral', counter: false, mode, style, tfs: cfg.tfs, minNeeded: min,
      scores: { long: L.score, short: S.score }, levels: { Long: L.lv, Short: S.lv }, bar: tr[tr.length - 1].t,
      model: 'MSNR + Alchemist', zones: levels.filter(q => q.fresh).map(q => ({ p: q.p, type: q.type, kind: q.kind, htf: !!q.htf }))
    };
    if (ok) { out.sl = r.lv.sl; out.tp = r.lv.tp; out.rr = r.lv.rr; }
    return out;
  }

  return { evaluate, ema, rsi, atr, pivots, msLevels, storyline, MIN_SCORE, MODES, STYLES };
});
