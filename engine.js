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

  function evaluate(o) {
    const none = (blockers, extra) => Object.assign({ direction: 'No Setup', score: 0, grade: '', reasons: [], blockers, lean: 'neutral', scores: { long: 0, short: 0 }, pending: true }, extra || {});
    const c = o.candles || {};
    const cut = cs => (cs && cs.length > 1 ? cs.slice(0, -1) : cs);
    const style = STYLES[o.style] ? o.style : 'day', cfg = STYLES[style];
    const a15 = cut(c[cfg.tfs.trigger]), a1 = cut(c[cfg.tfs.structure]), a4 = cut(c[cfg.tfs.bias]);
    if (!a15 || !a1 || !a4 || a15.length < 40 || a1.length < 60 || a4.length < 60) return none(['Loading candles…']);
    const price = +o.price; if (!(price > 0)) return none(['No live price']);
    const m = state(a15), h1 = state(a1), h4 = state(a4);
    if (!(h1.atr > 0)) return none(['Not enough history for ATR']);
    const mode = MODES[o.mode] ? o.mode : 'balanced';
    const ctx = { mode, cfg, h4, h1, m, price, crypto: !!o.crypto, hour: new Date(o.now || Date.now()).getUTCHours() };
    const L = scoreDir(1, ctx), S = scoreDir(-1, ctx);
    const min = o.minScore ? o.minScore + cfg.off : MODES[mode] + cfg.off;
    const best = L.score >= S.score ? { d: 1, r: L } : { d: -1, r: S };
    const need = min + (best.r.counter ? 5 : 0);
    const ok = best.r.block.length === 0 && best.r.score >= need;
    const blockers = best.r.block.slice(); if (!ok && best.r.score < need) blockers.push('score ' + best.r.score + '/100, needs ' + need + (best.r.counter ? ' (counter-trend)' : ''));
    const lvl = lv => ({ sl: lv.sl, tp: lv.tp, rr: lv.rr });
    const out = {
      direction: ok ? (best.d > 0 ? 'Long' : 'Short') : 'No Setup',
      score: best.r.score, grade: ok ? (best.r.score >= 82 ? 'A' : best.r.score >= 70 ? 'B' : 'C') : '',
      entry: price, atr: h1.atr, tf: '1H', reasons: best.r.why, blockers: ok ? [] : blockers,
      lean: best.d > 0 ? 'bullish' : 'bearish', counter: !!best.r.counter, mode, style, tfs: cfg.tfs, minNeeded: need, scores: { long: L.score, short: S.score },
      levels: { Long: lvl(L.lv), Short: lvl(S.lv) }, bar: m.cs[m.n].t
    };
    if (ok) { const lv = best.r.lv; out.sl = lv.sl; out.tp = lv.tp; out.rr = lv.rr; }
    return out;
  }

  return { evaluate, ema, rsi, atr, pivots, MIN_SCORE, MODES, STYLES };
});
