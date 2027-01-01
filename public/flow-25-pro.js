/* =====================================================================
   FLOW 2.5 PRO — motor de análisis de audio independiente para Fix Piano
   Archivo aparte: ponlo junto al HTML del piano (flow-25-pro.js).
   Si no está, el juego usa Flow 2.5 normal sin avisar de errores.

   API (window.FLOW25PRO):
     analyzeBuffer(audioBuffer, onProgress, ctl)   -> pk   (análisis profundo, cacheable)
     analyzeSamples(Float32Array mono, sr, onProgress, ctl) -> pk
     buildChart(pk, dificultad, "facil|normal|dificil|experto", semilla) -> { chart, meta }
     cacheVersion  -> string para invalidar cachés viejas

   Qué hace mejor que Flow 2.5:
     1) Doble pasada espectral: 5 bandas con ventana larga (tempo/sostén) + pasada fina
        de 11 ms solo para el tiempo exacto de cada ataque.
     2) Tempo por autocorrelación + refinado por peine, y pulso por programación
        dinámica (sigue los cambios de tempo en vez de una rejilla fija).
     3) Autocalibración: mide el desfase medio de los ataques contra la rejilla y la corrige.
     4) Teclas largas: sigue la energía y el tono de cada nota y absorbe notas débiles
        dentro del sostén, así salen MUCHAS más teclas largas y bien colocadas.
     5) Carriles por tono real de la melodía (cuartiles de cada canción).
     6) Teclas BOMBA: 3 por partida, sobre los golpes más fuertes, repartidas por la canción.
        La gráfica marca { bomb: true } y el juego les da +10 de combo.
   ===================================================================== */
(function (root) {
  "use strict";
  var VERSION = "2.5-pro.1", CACHE = "pro1";
  var tick = function () { return new Promise(function (r) { setTimeout(r, 0); }); };
  function chk(ctl) { if (ctl && ctl.skip) throw new Error("SKIP"); }
  function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function hashS(t) { var h = 7, s = String(t); for (var i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) >>> 0; return h; }
  function median(a) { if (!a.length) return 0; var s = a.slice().sort(function (x, y) { return x - y; }); return s[Math.floor(s.length / 2)]; }

  function makeFFT(N) {
    var lg = Math.log2(N), rev = new Uint32Array(N), cs = new Float64Array(N / 2), sn = new Float64Array(N / 2), i, b;
    for (i = 0; i < N; i++) { var r = 0; for (b = 0; b < lg; b++) if (i & (1 << b)) r |= 1 << (lg - 1 - b); rev[i] = r; }
    for (i = 0; i < N / 2; i++) { cs[i] = Math.cos(2 * Math.PI * i / N); sn[i] = -Math.sin(2 * Math.PI * i / N); }
    return function (re, im) {
      for (var i = 0; i < N; i++) { var j = rev[i]; if (j > i) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (var size = 2; size <= N; size <<= 1) {
        var half = size >> 1, step = N / size;
        for (var i2 = 0; i2 < N; i2 += size) for (var j2 = 0, k = 0; j2 < half; j2++, k += step) {
          var a = i2 + j2, bb = a + half, tr = re[bb] * cs[k] - im[bb] * sn[k], ti = re[bb] * sn[k] + im[bb] * cs[k];
          re[bb] = re[a] - tr; im[bb] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    };
  }

  /* ---------- entrada: AudioBuffer -> mono ~22 kHz ---------- */
  async function monoFromBuffer(buf) {
    var sr = buf.sampleRate, f = Math.max(1, Math.round(sr / 22050)), n = Math.floor(buf.length / f), y = new Float32Array(n);
    var a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
    for (var j = 0; j < n; j++) { var s = 0, o = j * f; for (var k = 0; k < f; k++) s += a[o + k] + b[o + k]; y[j] = s / (2 * f); if ((j & 0x3ffff) === 0x3ffff) await tick(); }
    return { y: y, sr: sr / f };
  }

  /* ---------- pasada espectral (SuperFlux por bandas) ---------- */
  async function spectralPass(y, sr, N, hop, detail, onProg, ctl) {
    var nF = Math.floor((y.length - N) / hop);
    if (nF < 120) throw new Error("SHORT");
    var fft = makeFFT(N), win = new Float32Array(N), re = new Float64Array(N), im = new Float64Array(N), bins = N >> 1, bh = sr / N, i, k;
    for (i = 0; i < N; i++) win[i] = .5 - .5 * Math.cos(2 * Math.PI * i / (N - 1));
    var EDGES = [[30, 120], [120, 300], [300, 1000], [1000, 3000], [3000, Math.min(9000, sr * .46)]];
    var bandOf = new Int8Array(bins).fill(-1), nb = [0, 0, 0, 0, 0];
    EDGES.forEach(function (e, bi) { var a = Math.max(1, Math.ceil(e[0] / bh)), b = Math.min(bins - 1, Math.floor(e[1] / bh)); for (var q = a; q <= b; q++) { bandOf[q] = bi; nb[bi]++; } });
    var dLo = Math.max(1, Math.ceil(80 / bh)), dHi = Math.min(bins - 1, Math.floor(2000 / bh));
    var out = { hopT: hop / sr, off: N / (2 * sr), n: nF, flux: new Float32Array(nF) };
    if (detail) { out.fl = []; out.en = []; for (i = 0; i < 5; i++) { out.fl.push(new Float32Array(nF)); out.en.push(new Float32Array(nF)); } out.rms = new Float32Array(nF); out.cen = new Float32Array(nF); out.dom = new Float32Array(nF); }
    var L = new Float32Array(bins), P = new Float32Array(bins), fS = [0, 0, 0, 0, 0], eS = [0, 0, 0, 0, 0];
    for (i = 0; i < nF; i++) {
      var o = i * hop, e = 0, v;
      for (k = 0; k < N; k++) { v = y[o + k]; e += v * v; re[k] = v * win[k]; im[k] = 0; }
      fft(re, im);
      var sw = P; P = L; L = sw;
      fS[0] = fS[1] = fS[2] = fS[3] = fS[4] = 0; eS[0] = eS[1] = eS[2] = eS[3] = eS[4] = 0;
      var cn = 0, cd = 0, dv = 0, dk = 0;
      for (k = 1; k < bins; k++) {
        var mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]); v = Math.log1p(100 * mag * 4 / N); L[k] = v;
        var bi = bandOf[k];
        if (bi >= 0) eS[bi] += mag;
        if (detail && k >= dLo && k <= dHi && v > dv) { dv = v; dk = k; }
        if (i === 0) continue;
        var pm = Math.max(P[k - 1], P[k], k + 1 < bins ? P[k + 1] : P[k]), df = v - pm;
        if (df > 0) { if (bi >= 0) fS[bi] += df; cn += df * k * bh; cd += df; }
      }
      var tot = 0;
      for (var b = 0; b < 5; b++) { var f = fS[b] / Math.max(1, nb[b]); tot += f; if (detail) { out.fl[b][i] = f; out.en[b][i] = eS[b] / Math.max(1, nb[b]); } }
      out.flux[i] = tot;
      if (detail) { out.rms[i] = Math.sqrt(e / N); out.cen[i] = cd > 0 ? cn / cd : 0; out.dom[i] = dv > .8 ? dk * bh : 0; }
      if (i % 48 === 0) { chk(ctl); if (onProg) onProg(i / nF); await tick(); }
    }
    return out;
  }

  async function analyzeSamples(y, sr, onProg, ctl) {
    var Na = Math.max(1024, Math.min(4096, 1 << Math.round(Math.log2(.093 * sr))));
    var A = await spectralPass(y, sr, Na, Na >> 2, true, function (f) { if (onProg) onProg(f * .62); }, ctl);
    var F = await spectralPass(y, sr, Na >> 1, Na >> 3, false, function (f) { if (onProg) onProg(.62 + f * .38); }, ctl);
    return { v: CACHE, engine: VERSION, sr: sr, dur: y.length / sr, A: A, F: F };
  }
  async function analyzeBuffer(buf, onProg, ctl) {
    var m = await monoFromBuffer(buf);
    return analyzeSamples(m.y, m.sr, onProg, ctl);
  }

  /* ---------- tempo + pulso ---------- */
  function normArr(a) {
    var s = Float32Array.from(a).filter(function (v) { return v > 0; }).sort(), p = s.length ? s[Math.floor(s.length * .92)] : 1, k = p > 0 ? 1 / p : 1, o = new Float32Array(a.length);
    for (var i = 0; i < a.length; i++) o[i] = Math.min(3, a[i] * k);
    return o;
  }
  function tempoOf(osf, hT, off, dur) {
    var n = osf.length, mu = 0, i, x = new Float32Array(n);
    for (i = 0; i < n; i++) mu += osf[i]; mu /= n; for (i = 0; i < n; i++) x[i] = osf[i] - mu;
    var lo = Math.max(2, Math.floor(60 / 200 / hT)), hi = Math.ceil(60 / 60 / hT), maxL = hi * 4 + 2, ac = new Float64Array(maxL + 1);
    for (var lag = lo; lag <= Math.min(maxL, n - 2); lag++) { var s = 0; for (i = 0; i + lag < n; i++) s += x[i] * x[i + lag]; ac[lag] = s / (n - lag); }
    var best = -1e9, bl = lo, sum = 0, cnt = 0;
    for (lag = lo; lag <= hi; lag++) {
      var bpm = 60 / (lag * hT), pri = Math.exp(-.5 * Math.pow(Math.log2(bpm / 120) / .75, 2));
      var v = (ac[lag] + .5 * (ac[lag * 2] || 0) + .25 * (ac[lag * 4] || 0)) * pri; sum += Math.max(0, v); cnt++;
      if (v > best) { best = v; bl = lag; }
    }
    var bpm0 = 60 / (bl * hT); while (bpm0 > 170) bpm0 /= 2; while (bpm0 < 70) bpm0 *= 2;
    var at = function (t) { var p = (t - off) / hT, q = Math.floor(p); if (q < 0 || q + 1 >= n) return 0; var f = p - q; return osf[q] * (1 - f) + osf[q + 1] * f; };
    var bb = bpm0, bv = -1;   // refinado por peine
    for (var c = -6; c <= 6; c += .25) {
      var bp = bpm0 * (1 + c / 100), per = 60 / bp;
      for (var ph = 0; ph < 16; ph++) { var tt = ph * per / 16, acc = 0, m = 0; for (; tt < dur; tt += per) { acc += at(tt); m++; } acc /= Math.max(1, m); if (acc > bv) { bv = acc; bb = bp; } }
    }
    return { bpm: bb, period: 60 / bb, conf: best / ((sum / cnt) || 1) };
  }
  function dpBeats(osf, hT, off, period) {
    var n = osf.length, P = period / hT, lo = Math.max(1, Math.round(P * .55)), hi = Math.round(P * 1.8), alpha = 70, sc = new Float64Array(n), bk = new Int32Array(n).fill(-1), t, d, sd = 0, mu = 0;
    for (t = 0; t < n; t++) mu += osf[t]; mu /= n; for (t = 0; t < n; t++) sd += (osf[t] - mu) * (osf[t] - mu); sd = Math.sqrt(sd / n) || 1;
    for (t = 0; t < n; t++) {
      var o = (osf[t] - mu) / sd, best = -1e9, bi = -1;
      for (d = lo; d <= hi; d++) { var p = t - d; if (p < 0) break; var v = sc[p] - alpha * Math.pow(Math.log(d / P), 2); if (v > best) { best = v; bi = p; } }
      sc[t] = o + (bi >= 0 ? best : 0); bk[t] = bi;
    }
    var end = n - 1, bv = -1e9; for (t = Math.max(0, n - Math.round(P * 1.5)); t < n; t++) if (sc[t] > bv) { bv = sc[t]; end = t; }
    var idx = []; for (t = end; t >= 0; t = bk[t]) { idx.push(t); if (bk[t] < 0) break; }
    idx.reverse();
    return idx.map(function (q) { return q * hT + off; });
  }
  function buildGrid(beats, period, dur) {
    var B = beats.slice();
    while (B.length && B[0] > .05 + period) B.unshift(B[0] - period);
    while (B[B.length - 1] < dur) B.push(B[B.length - 1] + period);
    var g = [];
    for (var i = 0; i + 1 < B.length; i++) { var a = B[i], s = (B[i + 1] - a) / 4; for (var q = 0; q < 4; q++) g.push({ t: a + q * s, sub: q, b: i, len: s }); }
    return g;
  }
  function nearestSlot(grid, t) {
    var lo = 0, hi = grid.length - 1;
    while (lo < hi) { var m = (lo + hi) >> 1; if (grid[m].t < t) lo = m + 1; else hi = m; }
    var c = grid[lo], p = lo > 0 ? grid[lo - 1] : null;
    return p && Math.abs(p.t - t) < Math.abs(c.t - t) ? p : c;
  }

  /* ---------- gráfica ---------- */
  function buildChart(pk, d, dKey, seed) {
    var A = pk.A, F = pk.F, n = A.n, hT = A.hopT, off = A.off, dur = pk.dur, rnd = mulberry32(hashS(seed + "|pro|" + dKey)), i, k;
    var W = [.8, 1, .85, .7, .5], nf = A.fl.map(normArr), osf = new Float32Array(n), gMean = 0;
    for (i = 0; i < n; i++) { var s = 0; for (k = 0; k < 5; k++) s += W[k] * nf[k][i]; osf[i] = s; }
    for (i = 1; i < n - 1; i++) osf[i] = .2 * osf[i - 1] + .6 * osf[i] + .2 * osf[i + 1];
    for (i = 0; i < n; i++) gMean += osf[i]; gMean /= n;
    var fe = normArr(F.flux), fn = F.n, fh = F.hopT, fo = F.off;
    var fineAt = function (t) {   // ataque exacto cerca de t (±45 ms)
      var c = Math.round((t - fo) / fh), r = Math.round(.045 / fh), bi = -1, bv = 0;
      for (var j = Math.max(1, c - r); j <= Math.min(fn - 2, c + r); j++) if (fe[j] > bv && fe[j] >= fe[j - 1] && fe[j] >= fe[j + 1]) { bv = fe[j]; bi = j; }
      return bi >= 0 ? bi * fh + fo : t;
    };
    /* energía local */
    var wE = Math.max(1, Math.round(.5 / hT)), pr = new Float64Array(n + 1), en = new Float32Array(n);
    for (i = 0; i < n; i++) pr[i + 1] = pr[i] + A.rms[i];
    for (i = 0; i < n; i++) { var a0 = Math.max(0, i - wE), b0 = Math.min(n, i + wE + 1); en[i] = (pr[b0] - pr[a0]) / (b0 - a0); }
    { var se = Float32Array.from(en).sort(), pe = se[Math.floor(se.length * .95)] || 1; for (i = 0; i < n; i++) en[i] = Math.min(1.2, en[i] / pe); }
    /* tempo y pulso */
    var tempo = tempoOf(osf, hT, off, dur), beats = dpBeats(osf, hT, off, tempo.period), bs = 0, bandMean = A.en.map(function (e) { var m = 0; for (var q = 0; q < e.length; q++) m += e[q]; return m / e.length + 1e-9; });
    for (i = 0; i < beats.length; i++) { var qi = Math.round((beats[i] - off) / hT); bs += osf[Math.max(0, Math.min(n - 1, qi))]; }
    var beatConf = beats.length ? bs / beats.length / (gMean || 1) : 0;
    beats = beats.map(function (t) { return fineAt(t); });   // pulso afinado con la pasada de 11 ms
    for (i = 1; i < beats.length; i++) if (beats[i] <= beats[i - 1] + .08) beats[i] = beats[i - 1] + tempo.period * .5;
    var snapOn = beats.length > 12 && beatConf > 1.15;
    if (snapOn) { var iv = []; for (i = 1; i < beats.length; i++) iv.push(beats[i] - beats[i - 1]); tempo.period = median(iv) || tempo.period; tempo.bpm = 60 / tempo.period; }
    var grid = snapOn ? buildGrid(beats, tempo.period, dur) : [];
    /* candidatos: picos adaptativos de la envolvente */
    var DEL = { facil: 1.7, normal: 1.15, dificil: .75, experto: .45 }[dKey] || 1.15;
    var pL = new Float64Array(n + 1), pS = new Float64Array(n + 1);
    for (i = 0; i < n; i++) { pL[i + 1] = pL[i] + osf[i]; pS[i + 1] = pS[i] + osf[i] * osf[i]; }
    var hw = Math.max(3, Math.round(.4 / hT)), cand = [];
    for (i = 2; i < n - 2; i++) {
      var v = osf[i]; if (v < osf[i - 1] || v < osf[i + 1] || v < osf[i - 2] || v < osf[i + 2]) continue;
      var a1 = Math.max(0, i - hw), b1 = Math.min(n, i + hw + 1), c1 = b1 - a1, mean = (pL[b1] - pL[a1]) / c1, sd = Math.sqrt(Math.max(0, (pS[b1] - pS[a1]) / c1 - mean * mean));
      if (v > mean + DEL * (1.35 - .7 * Math.min(1, en[i])) * sd + .08) cand.push({ t: fineAt(i * hT + off), i: i, s: v });
    }
    var ss = cand.map(function (c) { return c.s; }).sort(function (x, y) { return x - y; }), strong = ss[Math.floor(ss.length * .75)] || 1;
    var cap = { facil: 1, normal: 2, dificil: 3, experto: 4 }[dKey] || 2, gapMin = d.gap;

    function select(shift) {
      var sel = [], resid = [];
      cand.forEach(function (c) {
        var t = c.t, sub = -1, bIx = -1;
        if (snapOn) {
          var sl = nearestSlot(grid, t - shift), tol = Math.min(.06, .42 * sl.len);
          if (Math.abs(sl.t + shift - t) <= tol) { if (c.s > strong * .7) resid.push(t - (sl.t + shift)); t = sl.t + shift; sub = sl.sub; bIx = sl.b; }
          else { bIx = sl.b; if (dKey === "facil" || dKey === "normal" || c.s < strong * 1.05) return; }
          if ((sub === 1 || sub === 3) && (dKey === "facil" || (dKey === "normal" && c.s < strong) || (dKey === "dificil" && c.s < strong * .6))) return;
          if (sub === 2 && dKey === "facil" && c.s < strong * .8) return;
        }
        sel.push({ t: t, w: c.s * (sub === 0 ? 1.35 : sub === 2 ? 1.15 : sub < 0 ? .85 : .9), i: c.i, b: bIx, sub: sub });
      });
      return { sel: sel, resid: resid };
    }
    var r1 = select(0), shift = 0;
    if (snapOn && r1.resid.length > 8) { var md = median(r1.resid); if (Math.abs(md) > .012) { shift = Math.max(-.045, Math.min(.045, md)); r1 = select(shift); } }   // autocalibración
    var sel = r1.sel.sort(function (a, b) { return b.w - a.w; });
    var kept = [], perBeat = {};
    var lowerIdx = function (t) { var lo = 0, hi = kept.length; while (lo < hi) { var m = (lo + hi) >> 1; if (kept[m].t < t) lo = m + 1; else hi = m; } return lo; };
    sel.forEach(function (c) {
      if (c.t < .45 || c.t > dur - .4) return;
      var ix = lowerIdx(c.t);
      if ((ix < kept.length && kept[ix].t - c.t < gapMin) || (ix > 0 && c.t - kept[ix - 1].t < gapMin)) return;
      if (snapOn && c.b >= 0 && (perBeat[c.b] || 0) >= cap) return;
      kept.splice(ix, 0, c); if (c.b >= 0) perBeat[c.b] = (perBeat[c.b] || 0) + 1;
    });
    /* relleno musical en fácil/normal */
    if (snapOn && (dKey === "facil" || dKey === "normal")) {
      var hole = dKey === "facil" ? 2.4 : 1.7, adds = [];
      for (k = 0; k + 1 < kept.length; k++) {
        var pa = kept[k], pb = kept[k + 1]; if (pb.t - pa.t <= hole) continue;
        var ee = 0, cc = 0; for (i = Math.round((pa.t + .3 - off) / hT); i < Math.round((pb.t - .3 - off) / hT) && i < n; i++) { ee += en[i]; cc++; }
        if (!cc || ee / cc <= .3) continue;
        var lastT = -9;
        grid.forEach(function (g) { if (g.sub === 0 && g.t > pa.t + gapMin * 1.2 && g.t < pb.t - gapMin * 1.2 && g.t - lastT >= gapMin * 1.15) { adds.push({ t: g.t, w: 0, i: Math.max(0, Math.round((g.t - off) / hT)), b: g.b, sub: 0 }); lastT = g.t; } });
      }
      if (adds.length) { kept = kept.concat(adds).sort(function (x, y) { return x.t - y.t; }); }
    }
    var notes = kept;

    /* ---------- TECLAS LARGAS: sostén por energía + tono ---------- */
    var holdRatio = { facil: .2, normal: .3, dificil: .36, experto: .4 }[dKey] || .3, minHold = .5, maxHold = 2.7, holdCand = [];
    var semis = function (f) { return f > 0 ? 12 * Math.log2(f / 440) : null; };
    notes.forEach(function (a, ix) {
      a.dur = 0;
      var i0 = Math.max(0, Math.round((a.t - off) / hT)), ps = Math.min(n - 1, i0 + Math.max(3, Math.round(.07 / hT))), pe = Math.min(n - 1, ps + 3), bd = 1, bestE = 0, pkv = 0;
      for (var b = 1; b <= 3; b++) { var mx = 0; for (var q = ps; q <= pe; q++) mx = Math.max(mx, A.en[b][q]); var ww = mx / bandMean[b]; if (ww > bestE) { bestE = ww; bd = b; pkv = mx; } }
      if (pkv <= 0) return;
      var p0 = []; for (var q3 = ps; q3 <= pe; q3++) { var sm = semis(A.dom[q3]); if (sm !== null) p0.push(sm); }
      var base = p0.length ? median(p0) : null, last = pe, bad = 0, maxI = Math.min(n - 1, i0 + Math.round(maxHold / hT));
      for (var j = pe + 1; j <= maxI; j++) {
        var okE = A.en[bd][j] >= pkv * .55, smj = semis(A.dom[j]), okP = base === null || smj === null || Math.abs(smj - base) <= 2.2;
        var newHit = A.fl[bd][j] > 2.2 * (A.fl[bd][i0] + 1e-3) + .3 && j > i0 + 6;
        if (okE && okP && !newHit) { last = j; bad = 0; } else if (++bad >= 3) break;
      }
      var sus = (last - i0) * hT, nxt = notes[ix + 1] ? notes[ix + 1].t : dur;
      if (sus < minHold) return;
      var tail = A.en[bd][last] / pkv;
      holdCand.push({ ix: ix, sus: Math.min(maxHold, sus), score: Math.min(maxHold, sus) * (.6 + .4 * Math.min(1, tail + .3)) * (1 + .2 * (a.w > strong ? 1 : 0)), nxt: nxt });
    });
    holdCand.sort(function (x, y) { return y.score - x.score; });
    var target = Math.round(notes.length * holdRatio * 1.15), taken = {}, absorb = {}, madeN = 0;
    var busyUntil = function (ix) { return notes[ix].t + notes[ix].dur; };
    var chosen = [];
    for (k = 0; k < holdCand.length && madeN < target; k++) {
      var hc = holdCand[k], an = notes[hc.ix]; if (taken[hc.ix] || absorb[hc.ix]) continue;
      var dd = hc.sus, absList = [], j2 = hc.ix + 1, blocked = false;
      while (j2 < notes.length && notes[j2].t < an.t + dd - .3) {
        if (taken[j2] || absorb[j2] || notes[j2].w > strong * .95 || absList.length >= 2) { blocked = true; break; }
        absList.push(j2); j2++;
      }
      var nxtT = j2 < notes.length ? notes[j2].t : dur;
      if (blocked) dd = Math.min(dd, nxtT - an.t - .3); else dd = Math.min(dd, nxtT - an.t - .3);
      if (blocked) absList = [];
      if (hc.ix > 0 && (taken[hc.ix - 1] && notes[hc.ix - 1].t + notes[hc.ix - 1].dur > an.t - .12)) continue;
      if (dd < minHold) continue;
      if (snapOn) { var bestEnd = 0; grid.forEach(function (g) { if (g.sub % 2 === 0) { var e2 = g.t - an.t; if (e2 >= minHold && e2 <= dd + .06 && Math.abs(e2 - dd) < Math.abs(bestEnd - dd)) bestEnd = e2; } }); if (bestEnd >= minHold) dd = Math.min(dd, bestEnd); }
      absList.forEach(function (q) { absorb[q] = true; });
      an.dur = dd; taken[hc.ix] = true; madeN++; chosen.push(hc.ix);
    }
    notes = notes.filter(function (a, ix) { return !absorb[ix]; });

    /* ---------- carriles por tono real de cada canción ---------- */
    var pv = notes.map(function (a) {
      var i0 = Math.max(0, Math.min(n - 1, Math.round((a.t - off) / hT))), arr = [];
      for (var q = i0; q <= Math.min(n - 1, i0 + 3); q++) if (A.dom[q] > 0) arr.push(Math.log2(A.dom[q] / 100));
      if (arr.length) return median(arr);
      return A.cen[i0] > 0 ? Math.log2(A.cen[i0] / 100) : 2;
    });
    var sp = pv.slice().sort(function (x, y) { return x - y; }), q1 = sp[Math.floor(sp.length * .25)], q2 = sp[Math.floor(sp.length * .5)], q3 = sp[Math.floor(sp.length * .75)];
    var prev = -1, prev2 = -1, prevT = -9, run = 0, dir = rnd() < .5 ? 1 : -1;
    notes.forEach(function (a, ix) {
      var lane = pv[ix] < q1 ? 0 : pv[ix] < q2 ? 1 : pv[ix] < q3 ? 2 : 3, gp = a.t - prevT;
      if (gp < .3) run++; else run = 0;
      if (run >= 2 && prev >= 0) { lane = prev + dir; if (lane < 0 || lane > 3) { dir = -dir; lane = prev + dir; } }
      else {
        if (lane === prev && (gp < .55 || rnd() < .75)) { var o = [lane - 1, lane + 1].filter(function (v) { return v >= 0 && v < 4; }); lane = o[Math.floor(rnd() * o.length)]; }
        else if (lane === prev2 && prev !== lane && rnd() < .3) { var o2 = [lane - 1, lane + 1].filter(function (v) { return v >= 0 && v < 4 && v !== prev; }); if (o2.length) lane = o2[Math.floor(rnd() * o2.length)]; }
        if (run === 0 && rnd() < .5) dir = rnd() < .5 ? 1 : -1;
      }
      a.lane = lane; prev2 = prev; prev = lane; prevT = a.t + (a.dur || 0) * .0;
    });

    /* ---------- BOMBAS: 3 por partida sobre los golpes más fuertes ---------- */
    var bombs = 0;
    if (notes.length >= 12) {
      var tEnd = notes[notes.length - 1].t, tIni = notes[0].t, span = Math.max(1, tEnd - tIni), zones = [[.2, .34], [.46, .6], [.72, .86]];
      zones.forEach(function (z) {
        var best = -1, bw = -1;
        notes.forEach(function (a, ix) {
          if (a.bomb || a.dur > 0) return;
          var f = (a.t - tIni) / span; if (f < z[0] || f > z[1]) return;
          var pvN = notes[ix - 1], nx = notes[ix + 1];
          if (pvN && (a.t - (pvN.t + (pvN.dur || 0)) < .35)) return;
          if (nx && nx.t - a.t < .35) return;
          if (a.w > bw) { bw = a.w; best = ix; }
        });
        if (best >= 0) { notes[best].bomb = true; bombs++; }
      });
      if (bombs < 3) {   // plan B: relajar condiciones de aislamiento
        zones.forEach(function (z, zi) {
          if (notes.some(function (a) { var f = (a.t - tIni) / span; return a.bomb && f >= z[0] && f <= z[1]; })) return;
          var best = -1, bw = -1;
          notes.forEach(function (a, ix) { var f = (a.t - tIni) / span; if (!a.bomb && !a.dur && f >= z[0] && f <= z[1] && a.w > bw) { bw = a.w; best = ix; } });
          if (best >= 0) { notes[best].bomb = true; bombs++; }
        });
      }
    }
    var holds = 0, chart = notes.map(function (a) {
      var o = { t: Math.round(a.t * 1000) / 1000, lane: a.lane, dur: a.dur ? Math.round(a.dur * 1000) / 1000 : 0 };
      if (a.dur) holds++; if (a.bomb) o.bomb = true; return o;
    });
    return { chart: chart, meta: { engine: "Flow 2.5 Pro", bpm: tempo.bpm, conf: tempo.conf, notes: chart.length, beats: beats.length, snap: snapOn, holds: holds, bombs: bombs, shiftMs: Math.round(shift * 1000) } };
  }

  root.FLOW25PRO = { version: VERSION, cacheVersion: CACHE, analyzeBuffer: analyzeBuffer, analyzeSamples: analyzeSamples, buildChart: buildChart };
})(typeof window !== "undefined" ? window : this);
