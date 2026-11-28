/*
  clasificador.js — Reconocimiento del alfabeto dactilológico LSM con k-NN
  -----------------------------------------------------------------------
  Vector de características (99 valores):
    · Forma (63): 21 landmarks centrados en la muñeca, escalados por el tamaño
      de la palma (muñeca→nudillo medio), espejo para mano izquierda.
      Se conserva la orientación: en LSM importa (G/H horizontales, P, Q…).
    · Movimiento (36): trayectoria de la punta del índice (8), meñique (20) y
      muñeca (0) en los últimos ~0.8 s, remuestreada a 6 puntos y relativa al
      inicio. Para letras estáticas ≈ 0; para J, K, Ñ, Q, X, Z… dibuja el trazo.
  Se entrena grabando ejemplos de cada letra (no requiere TensorFlow).
*/
(function (g) {
  'use strict';

  const LETRAS = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','Ñ','O','P','Q','R','S','T','U','V','W','X','Y','Z'];
  const ESPECIALES = { _ESP: 'Espacio', _BOR: 'Borrar' };
  // Letras del alfabeto LSM que se realizan con movimiento
  const DINAMICAS = new Set(['J','K','Ñ','Q','X','Z']);

  const MOTION_TIPS = [8, 20, 0];
  const MOTION_PTS = 6;
  const MOTION_WINDOW_MS = 800;

  const DIM_SHAPE = 63, DIM_MOTION = MOTION_TIPS.length * MOTION_PTS * 2;

  class Featurizer {
    constructor() { this.hist = []; }
    reset() { this.hist = []; }

    // lm: 21 landmarks MediaPipe {x,y,z} normalizados; aspect = ancho/alto del video
    // isLeft: etiqueta de MediaPipe; t: ms
    compute(lm, aspect, isLeft, t) {
      const sx = isLeft ? -1 : 1;
      const P = lm.map(p => [p.x * aspect * sx, p.y, p.z * aspect]);
      const w = P[0], m = P[9];
      const scale = Math.hypot(m[0] - w[0], m[1] - w[1]) || 1e-6;

      const shape = new Array(DIM_SHAPE);
      for (let i = 0; i < 21; i++) {
        shape[i * 3]     = (P[i][0] - w[0]) / scale;
        shape[i * 3 + 1] = (P[i][1] - w[1]) / scale;
        shape[i * 3 + 2] = (P[i][2] - w[2]) / scale * 0.5;   // z es más ruidoso: pesa la mitad
      }

      // historial de movimiento (coordenadas absolutas / escala)
      this.hist.push({ t, pts: MOTION_TIPS.map(i => [P[i][0] / scale, P[i][1] / scale]) });
      while (this.hist.length && t - this.hist[0].t > MOTION_WINDOW_MS) this.hist.shift();

      const motion = new Array(DIM_MOTION).fill(0);
      if (this.hist.length >= 3) {
        const t0 = this.hist[0].t, span = t - t0;
        if (span > MOTION_WINDOW_MS * 0.5) {
          for (let k = 0; k < MOTION_PTS; k++) {
            const tk = t0 + span * (k / (MOTION_PTS - 1));
            const s = this._sample(tk);
            for (let j = 0; j < MOTION_TIPS.length; j++) {
              const base = this.hist[0].pts[j];
              motion[(j * MOTION_PTS + k) * 2]     = s[j][0] - base[0];
              motion[(j * MOTION_PTS + k) * 2 + 1] = s[j][1] - base[1];
            }
          }
        }
      }
      return shape.concat(motion);
    }

    _sample(tk) {
      const h = this.hist;
      let i = 1;
      while (i < h.length - 1 && h[i].t < tk) i++;
      const a = h[i - 1], b = h[i];
      const f = b.t === a.t ? 0 : Math.min(1, Math.max(0, (tk - a.t) / (b.t - a.t)));
      return a.pts.map((p, j) => [p[0] + (b.pts[j][0] - p[0]) * f, p[1] + (b.pts[j][1] - p[1]) * f]);
    }

    // energía de movimiento (para saber si la mano está quieta)
    static motionEnergy(vec) {
      let e = 0;
      for (let i = DIM_SHAPE; i < vec.length; i++) e = Math.max(e, Math.abs(vec[i]));
      return e;
    }
  }

  class KnnLSM {
    constructor() {
      this.data = {};               // etiqueta -> [vectores]
      this.k = 5;
      this.motionWeight = 1.0;
      this.maxPerLabel = 80;
      this.threshold = 1.6;         // distancia máxima media aceptada (se autoajusta)
    }

    add(label, vec) {
      const arr = (this.data[label] = this.data[label] || []);
      arr.push(vec.map(v => Math.round(v * 1000) / 1000));
      if (arr.length > this.maxPerLabel) arr.splice(Math.floor(Math.random() * arr.length), 1);
    }
    clear(label) { if (label) delete this.data[label]; else this.data = {}; }
    count(label) { return (this.data[label] || []).length; }
    get size() { return Object.values(this.data).reduce((s, a) => s + a.length, 0); }

    dist(a, b) {
      let s = 0;
      for (let i = 0; i < DIM_SHAPE; i++) { const d = a[i] - b[i]; s += d * d; }
      const w2 = this.motionWeight * this.motionWeight;
      for (let i = DIM_SHAPE; i < a.length; i++) { const d = a[i] - b[i]; s += w2 * d * d; }
      return Math.sqrt(s);
    }

    // Devuelve {label, conf (0..1), dist, ranking}
    predict(vec, exclude) {
      const best = [];                // [d, label] ordenado, tamaño k
      for (const [label, arr] of Object.entries(this.data)) {
        for (const v of arr) {
          if (v === exclude) continue;
          const d = this.dist(vec, v);
          if (best.length < this.k || d < best[best.length - 1][0]) {
            best.push([d, label]);
            best.sort((x, y) => x[0] - y[0]);
            if (best.length > this.k) best.pop();
          }
        }
      }
      if (!best.length) return { label: null, conf: 0, dist: Infinity, ranking: [] };
      const votes = {};
      for (const [d, l] of best) votes[l] = (votes[l] || 0) + 1 / (d + 1e-3);   // voto ponderado por cercanía
      const ranking = Object.entries(votes).sort((a, b) => b[1] - a[1]);
      const total = ranking.reduce((s, r) => s + r[1], 0);
      const label = ranking[0][0];
      const mine = best.filter(b => b[1] === label);
      const meanD = mine.reduce((s, b) => s + b[0], 0) / mine.length;
      return { label, conf: ranking[0][1] / total, dist: meanD, ranking: ranking.map(r => [r[0], r[1] / total]) };
    }

    // Validación leave-one-out: precisión por letra + umbral sugerido
    evaluate() {
      const per = {}, nn = [];
      let ok = 0, n = 0;
      const confusions = {};
      for (const [label, arr] of Object.entries(this.data)) {
        per[label] = { ok: 0, n: 0 };
        for (const v of arr) {
          const p = this.predict(v, v);
          per[label].n++; n++;
          if (p.label === label) { per[label].ok++; ok++; nn.push(p.dist); }
          else { const key = label + '→' + p.label; confusions[key] = (confusions[key] || 0) + 1; }
        }
      }
      nn.sort((a, b) => a - b);
      const p95 = nn.length ? nn[Math.floor(nn.length * 0.95)] : this.threshold;
      return {
        accuracy: n ? ok / n : 0, n, per,
        confusions: Object.entries(confusions).sort((a, b) => b[1] - a[1]).slice(0, 8),
        suggestedThreshold: Math.round(p95 * 1.5 * 100) / 100
      };
    }

    toJSON() {
      return { formato: 'lsm-knn', version: 1, dims: DIM_SHAPE + DIM_MOTION,
               k: this.k, motionWeight: this.motionWeight, threshold: this.threshold, data: this.data };
    }
    load(obj) {
      if (!obj || obj.formato !== 'lsm-knn') throw new Error('Archivo de modelo no válido');
      if (obj.dims !== DIM_SHAPE + DIM_MOTION) throw new Error('El modelo tiene otra dimensión de características');
      this.data = obj.data || {};
      this.k = obj.k || 5;
      this.motionWeight = obj.motionWeight ?? 1.0;
      this.threshold = obj.threshold || 1.6;
    }
  }

  g.LSM = { LETRAS, ESPECIALES, DINAMICAS, Featurizer, KnnLSM, DIM_SHAPE, DIM_MOTION };
})(typeof window !== 'undefined' ? window : globalThis);
