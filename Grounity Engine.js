/*!
 * Grounity 3.0 — Motor independiente de separación vocal y fondo para Fix Piano
 * Sin dependencias externas · Compatible con WebView Android, Chrome, Safari y Firefox
 * Soporta:
 *   - Canciones integradas en la APK (AudioBuffer vía bridgeAsset / fetch / XHR)
 *   - Canciones importadas (IndexedDB / ZIP)
 *   - Modos: "instrumental" (sin voz), "karaoke" (voz baja), "vocal" (sin fondo / solo voz)
 *   - Fallback en tiempo real seguro para altavoces mono (sin cancelación de fase)
 */
(function (root) {
  "use strict";

  const VERSION = "3.0.0";

  function makeFFT(N) {
    const lg = Math.log2(N) | 0;
    const rev = new Uint32Array(N);
    const cs = new Float32Array(N >> 1);
    const sn = new Float32Array(N >> 1);
    for (let i = 0; i < N; i++) {
      let r = 0;
      for (let b = 0; b < lg; b++) {
        if (i & (1 << b)) r |= 1 << (lg - 1 - b);
      }
      rev[i] = r;
    }
    for (let i = 0; i < (N >> 1); i++) {
      const a = (2 * Math.PI * i) / N;
      cs[i] = Math.cos(a);
      sn[i] = -Math.sin(a);
    }
    return {
      forward(re, im) {
        for (let i = 0; i < N; i++) {
          const j = rev[i];
          if (j > i) {
            let t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
          }
        }
        for (let size = 2; size <= N; size <<= 1) {
          const half = size >> 1;
          const step = N / size;
          for (let i = 0; i < N; i += size) {
            for (let j = 0, k = 0; j < half; j++, k += step) {
              const a = i + j;
              const b = a + half;
              const c = cs[k];
              const s = sn[k];
              const tr = re[b] * c - im[b] * s;
              const ti = re[b] * s + im[b] * c;
              re[b] = re[a] - tr;
              im[b] = im[a] - ti;
              re[a] += tr;
              im[a] += ti;
            }
          }
        }
      },
      inverse(re, im) {
        for (let i = 0; i < N; i++) im[i] = -im[i];
        this.forward(re, im);
        const inv = 1 / N;
        for (let i = 0; i < N; i++) {
          re[i] *= inv;
          im[i] = -im[i] * inv;
        }
      }
    };
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function tick() {
    return new Promise(r => setTimeout(r, 0));
  }

  function vocalBandWeight(freq, mode) {
    if (mode === "vocal") {
      if (freq < 130 || freq > 6200) return 0;
      if (freq < 240) return (freq - 130) / 110;
      if (freq > 4200) return (6200 - freq) / 2000;
      return 1;
    }
    // Instrumental / Karaoke: protege sub-graves y aire/platos
    if (freq < 150 || freq > 6600) return 0;
    if (freq < 260) return (freq - 150) / 110;
    if (freq > 4400) return (6600 - freq) / 2200;
    // Leve énfasis en formantes vocales principales (500–3500 Hz)
    if (freq >= 500 && freq <= 3500) return 1.0;
    return 0.88;
  }

  /**
   * Comprueba si una pista estéreo es en realidad dual-mono (L == R)
   */
  function detectDualMono(L, R) {
    const len = L.length;
    const step = Math.max(1, Math.floor(len / 8000));
    let eMid = 0;
    let eSide = 0;
    for (let i = 0; i < len; i += step) {
      const m = 0.5 * (L[i] + R[i]);
      const s = 0.5 * (L[i] - R[i]);
      eMid += m * m;
      eSide += s * s;
    }
    if (eMid < 1e-8) return true;
    return (eSide / eMid) < 0.004;
  }

  /**
   * Normalización con limitador suave para garantizar que el audio nunca suene bajo ni roto
   */
  function normalizeBuffer(outBuf, targetPeak) {
    const ch = outBuf.numberOfChannels;
    let peak = 0;
    let rmsSum = 0;
    let count = 0;
    const step = Math.max(1, Math.floor(outBuf.length / 50000));
    for (let c = 0; c < ch; c++) {
      const d = outBuf.getChannelData(c);
      for (let i = 0; i < d.length; i++) {
        const a = d[i] < 0 ? -d[i] : d[i];
        if (a > peak) peak = a;
        if (i % step === 0) {
          rmsSum += a * a;
          count++;
        }
      }
    }
    if (peak < 1e-5) return false;
    const rms = Math.sqrt(rmsSum / Math.max(1, count));
    const maxGain = 3.2;
    const desiredByPeak = targetPeak / peak;
    const desiredByRms = rms > 1e-4 ? (0.20 / rms) : maxGain;
    const gain = clamp(Math.min(desiredByPeak, desiredByRms * 1.35), 0.35, maxGain);
    for (let c = 0; c < ch; c++) {
      const d = outBuf.getChannelData(c);
      for (let i = 0; i < d.length; i++) {
        let v = d[i] * gain;
        // Soft clip para evitar distorsión
        if (v > 0.94) v = 0.94 + 0.06 * Math.tanh((v - 0.94) * 10);
        else if (v < -0.94) v = -0.94 + 0.06 * Math.tanh((v + 0.94) * 10);
        d[i] = v;
      }
    }
    return true;
  }

  /**
   * Procesamiento DSP completo fuera de línea (STFT + Mid/Side adaptativo + máscara de formantes)
   * Funciona tanto en estéreo real como en dual-mono/mono.
   */
  async function processBuffer(ctx, srcBuf, options, onProgress) {
    const opts = Object.assign({
      mode: "instrumental", // "instrumental" | "karaoke" | "vocal"
      strength: 0.85,       // 0.35 .. 1.0
      pro: false
    }, options || {});

    const mode = (opts.mode === "vocal" || opts.mode === "karaoke") ? opts.mode : "instrumental";
    const pro = !!opts.pro;
    const rawStrength = clamp(Number(opts.strength) || (mode === "karaoke" ? 0.65 : 0.85), 0.25, 1.0);
    const strength = mode === "karaoke"
      ? clamp(rawStrength * 0.72, 0.3, 0.78)
      : pro ? clamp(rawStrength * 1.06, 0.5, 1.0) : clamp(rawStrength * 0.92, 0.4, 0.96);

    const sr = srcBuf.sampleRate;
    const len = srcBuf.length;
    const inCh = srcBuf.numberOfChannels;
    const srcL = srcBuf.getChannelData(0);
    const srcR = inCh >= 2 ? srcBuf.getChannelData(1) : srcL;

    const isDualMono = inCh < 2 || detectDualMono(srcL, srcR);
    const outCh = 2;
    const outBuf = ctx.createBuffer(outCh, len, sr);
    const outL = outBuf.getChannelData(0);
    const outR = outBuf.getChannelData(1);

    // Parámetros STFT optimizados para móvil (Pro usa ventana más fina para mayor precisión espectral)
    const N = pro ? 2048 : 1024;
    const hop = N >> 1;
    const bins = N >> 1;
    const binHz = sr / N;
    const fft = makeFFT(N);

    // Ventana Hann raíz (COLA exacto con 50% overlap usando análisis + síntesis Hann)
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      win[i] = Math.sin((Math.PI * i) / N);
    }

    // Pesos de banda vocal precalculados
    const bw = new Float32Array(bins + 1);
    for (let k = 0; k <= bins; k++) {
      bw[k] = vocalBandWeight(k * binHz, mode);
    }

    // Buffers de trabajo FFT reutilizables (bajo consumo de RAM)
    const mRe = new Float32Array(N);
    const mIm = new Float32Array(N);
    const sRe = new Float32Array(N);
    const sIm = new Float32Array(N);
    const normAcc = new Float32Array(len);

    // Memoria temporal para suavizar la máscara y evitar artefactos "metálicos"
    const prevMask = new Float32Array(bins + 1);
    prevMask.fill(1);
    const smoothAlpha = pro ? 0.52 : 0.42;

    // Piso espectral mínimo para evitar silencio total en modo instrumental
    const floorGain = mode === "vocal" ? 0.04 : mode === "karaoke" ? 0.24 : (pro ? 0.07 : 0.13);

    const totalFrames = Math.max(1, Math.ceil((len - N) / hop) + 1);
    let tSlice = performance.now();

    for (let frame = 0; frame < totalFrames; frame++) {
      const start = frame * hop;

      // Análisis con ventana
      for (let i = 0; i < N; i++) {
        const idx = start + i;
        const w = win[i];
        if (idx < len) {
          const l = srcL[idx];
          const r = srcR[idx];
          if (isDualMono) {
            mRe[i] = l * w;
            mIm[i] = 0;
          } else {
            mRe[i] = 0.5 * (l + r) * w;
            mIm[i] = 0;
            sRe[i] = 0.5 * (l - r) * w;
            sIm[i] = 0;
          }
        } else {
          mRe[i] = 0; mIm[i] = 0;
          sRe[i] = 0; sIm[i] = 0;
        }
      }

      fft.forward(mRe, mIm);
      if (!isDualMono) fft.forward(sRe, sIm);

      if (!isDualMono) {
        // Estéreo real: Máscara espectral Mid/Side Wiener-adaptativa
        for (let k = 0; k <= bins; k++) {
          const wBand = bw[k];
          const mr = mRe[k];
          const mi = mIm[k];
          const sr_ = sRe[k];
          const si_ = sIm[k];
          const eM = mr * mr + mi * mi;
          const eS = sr_ * sr_ + si_ * si_;
          const denom = eM + eS + 1e-12;
          // Similitud central: 1 = totalmente centrado (voz), 0 = equilibrado, -1 = lateral (música estéreo)
          const centerSim = (eM - eS) / denom;
          const cPos = centerSim > 0 ? Math.pow(centerSim, pro ? 1.1 : 1.35) : 0;

          let targetM = 1.0;
          let targetS = 1.0;

          if (mode === "vocal") {
            // Quitar fondo: conserva lo centrado en banda vocal, elimina graves/agudos/laterales
            const keepVocal = wBand * clamp(cPos * (1.15 + strength * 0.45), 0, 1);
            targetM = floorGain + (1 - floorGain) * keepVocal;
            targetS = (1 - strength * 0.92) * (0.35 + 0.65 * wBand);
          } else {
            // Quitar voz / Karaoke: atenúa únicamente la energía central vocal
            const vocalProb = wBand * cPos;
            const cut = clamp(strength * vocalProb * (pro ? 1.08 : 0.98), 0, 1 - floorGain);
            targetM = 1.0 - cut;
            // Realce sutil de la anchura instrumental para compensar la resta
            targetS = 1.0 + strength * wBand * (pro ? 0.24 : 0.14);
          }

          const gM = prevMask[k] * smoothAlpha + targetM * (1 - smoothAlpha);
          prevMask[k] = gM;

          mRe[k] = mr * gM;
          mIm[k] = mi * gM;
          sRe[k] = sr_ * targetS;
          sIm[k] = si_ * targetS;

          if (k > 0 && k < bins) {
            const sym = N - k;
            mRe[sym] = mRe[k];
            mIm[sym] = -mIm[k];
            sRe[sym] = sRe[k];
            sIm[sym] = -sIm[k];
          }
        }
      } else {
        // Mono / Dual-Mono: Detección espectral de formantes y picos armónicos vocales
        let avgE = 0;
        const binLo = Math.max(1, Math.floor(200 / binHz));
        const binHi = Math.min(bins - 1, Math.ceil(4500 / binHz));
        for (let k = binLo; k <= binHi; k++) {
          avgE += Math.hypot(mRe[k], mIm[k]);
        }
        avgE /= Math.max(1, binHi - binLo + 1);
        const refE = avgE + 1e-9;

        for (let k = 0; k <= bins; k++) {
          const wBand = bw[k];
          const mr = mRe[k];
          const mi = mIm[k];
          const mag = Math.hypot(mr, mi);
          // Picos dominantes en rango vocal suelen corresponder a la melodía vocal
          const prominence = clamp((mag / refE - 0.55) / 1.65, 0, 1);

          let targetM = 1.0;
          if (mode === "vocal") {
            targetM = floorGain + (1 - floorGain) * wBand * (0.25 + 0.75 * prominence);
          } else {
            const cut = clamp(strength * wBand * (0.58 + 0.42 * prominence), 0, 1 - floorGain);
            targetM = 1.0 - cut;
          }

          const gM = prevMask[k] * smoothAlpha + targetM * (1 - smoothAlpha);
          prevMask[k] = gM;

          mRe[k] = mr * gM;
          mIm[k] = mi * gM;

          if (k > 0 && k < bins) {
            const sym = N - k;
            mRe[sym] = mRe[k];
            mIm[sym] = -mIm[k];
          }
        }
      }

      fft.inverse(mRe, mIm);
      if (!isDualMono) fft.inverse(sRe, sIm);

      // Reconstrucción Overlap-Add (polaridad segura para mono y estéreo)
      for (let i = 0; i < N; i++) {
        const idx = start + i;
        if (idx >= len) break;
        const w = win[i];
        if (isDualMono) {
          const val = mRe[i] * w;
          outL[idx] += val;
          outR[idx] += val;
        } else {
          const mVal = mRe[i] * w;
          const sVal = sRe[i] * w;
          outL[idx] += mVal + sVal;
          outR[idx] += mVal - sVal;
        }
        normAcc[idx] += w * w;
      }

      if ((frame & 7) === 7 && performance.now() - tSlice > 14) {
        if (onProgress) onProgress(Math.min(0.95, frame / totalFrames));
        await tick();
        tSlice = performance.now();
      }
    }

    // Divide por la energía de ventana para reconstrucción exacta
    for (let i = 0; i < len; i++) {
      const d = normAcc[i] > 1e-4 ? 1 / normAcc[i] : 1;
      outL[i] *= d;
      outR[i] *= d;
    }

    // Garantiza buen volumen final en ambos modos
    const ok = normalizeBuffer(outBuf, 0.90);
    if (!ok) {
      // Seguridad absoluta: si algo saliera vacío, copia el original
      for (let i = 0; i < len; i++) {
        outL[i] = srcL[i];
        outR[i] = srcR[i];
      }
    }

    if (onProgress) onProgress(1);
    return {
      buffer: outBuf,
      meta: {
        engine: pro ? "Grounity 3.0 PRO" : "Grounity 3.0",
        version: VERSION,
        mode,
        strength,
        dualMono: isDualMono,
        fftSize: N,
        channels: outCh
      }
    };
  }

  /**
   * Grafo Web Audio en tiempo real (SOLO como respaldo cuando el WebView no permite decodificar bytes).
   * Diseñado para ser seguro en altavoces MONO (sin inversión de fase L-R / R-L que cancelaba el audio).
   */
  function connectRealtimeFallback(ctx, nodeIn, nodeOut, options) {
    const opts = Object.assign({
      mode: "instrumental",
      strength: 0.85,
      pro: false
    }, options || {});
    const mode = opts.mode || "instrumental";
    const strength = clamp(Number(opts.strength) || 0.85, 0.25, 1.0);
    const pro = !!opts.pro;

    if (mode === "vocal") {
      // Solo voz / sin fondo: pasa-banda vocal + realce de presencia
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 180;
      hp.Q.value = 0.8;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 4600;
      lp.Q.value = 0.8;

      const presence = ctx.createBiquadFilter();
      presence.type = "peaking";
      presence.frequency.value = 1900;
      presence.Q.value = 1.2;
      presence.gain.value = pro ? 8 : 5;

      const gain = ctx.createGain();
      gain.gain.value = 1.35;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 3.5;

      nodeIn.connect(hp);
      hp.connect(lp);
      lp.connect(presence);
      presence.connect(gain);
      gain.connect(comp);
      comp.connect(nodeOut);
      return { mode, engine: pro ? "Grounity 3.0 PRO (RT)" : "Grounity 3.0 (RT)" };
    }

    // Instrumental / Karaoke seguro en mono y estéreo: atenuación selectiva de formantes vocales
    const cut = mode === "karaoke" ? strength * 0.65 : strength;
    const f1 = ctx.createBiquadFilter();
    f1.type = "peaking"; f1.frequency.value = 340; f1.Q.value = 1.6; f1.gain.value = -(pro ? 13 : 9) * cut;
    const f2 = ctx.createBiquadFilter();
    f2.type = "peaking"; f2.frequency.value = 950; f2.Q.value = 1.4; f2.gain.value = -(pro ? 18 : 13) * cut;
    const f3 = ctx.createBiquadFilter();
    f3.type = "peaking"; f3.frequency.value = 2100; f3.Q.value = 1.5; f3.gain.value = -(pro ? 19 : 14) * cut;
    const f4 = ctx.createBiquadFilter();
    f4.type = "peaking"; f4.frequency.value = 3600; f4.Q.value = 1.6; f4.gain.value = -(pro ? 14 : 10) * cut;

    const ls = ctx.createBiquadFilter();
    ls.type = "lowshelf"; ls.frequency.value = 140; ls.gain.value = pro ? 4.5 : 3.0;
    const hs = ctx.createBiquadFilter();
    hs.type = "highshelf"; hs.frequency.value = 7200; hs.gain.value = pro ? 3.5 : 2.0;

    const makeup = ctx.createGain();
    makeup.gain.value = 1.25;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 12; comp.ratio.value = 3;

    nodeIn.connect(f1);
    f1.connect(f2);
    f2.connect(f3);
    f3.connect(f4);
    f4.connect(ls);
    ls.connect(hs);
    hs.connect(makeup);
    makeup.connect(comp);
    comp.connect(nodeOut);

    return { mode, engine: pro ? "Grounity 3.0 PRO (RT)" : "Grounity 3.0 (RT)" };
  }

  root.GROUNITY_ENGINE = {
    version: VERSION,
    modes: {
      instrumental: { label: "Sin voz (Instrumental)", desc: "Quita la voz para tocar solo con la música." },
      karaoke: { label: "Voz baja (Karaoke)", desc: "Reduce la voz y deja una guía suave." },
      vocal: { label: "Sin fondo (Solo voz)", desc: "Quita la música de fondo y aísla la voz." }
    },
    processBuffer,
    connectRealtimeFallback
  };
})(typeof window !== "undefined" ? window : this);