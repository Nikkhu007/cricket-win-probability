// Loads the quantised win-probability tables and answers lookups.
// Table layout (see tools/export_lookup.py):
//   (((t_idx*nR)+r_idx)*nB+(balls_remaining-1))*10+wickets

const cache = {};

async function inflate(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`failed to load ${url}`);
  if (!res.body || !("DecompressionStream" in window)) {
    throw new Error("this browser cannot inflate the model tables");
  }
  const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function loadModels(base = "./") {
  if (cache.manifest) return cache;
  const manifest = await fetch(`${base}data/manifest.json`, { cache: "no-store" }).then((r) => r.json());
  const v = manifest.build ? `?v=${manifest.build}` : "";
  cache.manifest = manifest;
  cache.tables = {};
  cache.innings1 = {};
  await Promise.all(
    manifest.tables.map(async (t) => {
      const fmt = t.format.toLowerCase();
      const [bytes, i1, range] = await Promise.all([
        inflate(`${base}data/wp_${fmt}.bin.gz${v}`),
        inflate(`${base}data/innings1_${fmt}.bin.gz${v}`),
        inflate(`${base}data/innings1_range_${fmt}.bin.gz${v}`),
      ]);
      cache.tables[t.format] = { ...t, bytes, nR: Math.floor(t.max_runs / t.run_step) + 1 };
      cache.innings1[t.format] = { bytes: i1, range, meta: (manifest.innings1 || {})[t.format] || {} };
    })
  );
  return cache;
}

// --- first innings: projection + likely final-total band -------------------

const PAR_RR = { T20: 8.0, ODI: 5.5 };

export function rrBin(format, score, ballsRemaining, totalBalls) {
  const bowled = Math.max(totalBalls - ballsRemaining, 1);
  const ratio = (score * 6) / bowled / PAR_RR[format];
  return ratio < 0.85 ? 0 : ratio <= 1.15 ? 1 : 2;
}

export function lookupProjection(format, { score, wickets, ballsRemaining }) {
  const i1 = cache.innings1?.[format];
  if (!i1 || !i1.meta || !i1.meta.balls) return null;
  const scoreIdx = Math.min(Math.max(Math.round(score / i1.meta.score_step), 0),
                            Math.floor(i1.meta.max_score / i1.meta.score_step));
  const wk = Math.min(Math.max(Math.round(wickets), 0), 9);
  const b = Math.min(Math.max(Math.round(ballsRemaining), 1), i1.meta.balls);
  const idx = (scoreIdx * 10 + wk) * i1.meta.balls + (b - 1);
  return i1.bytes[idx] / 255;
}

export function projectedRange(format, { score, wickets, ballsRemaining }) {
  const i1 = cache.innings1?.[format];
  if (!i1 || !i1.meta || !i1.meta.balls) return null;
  const wk = Math.min(Math.max(Math.round(wickets), 0), 9);
  const nb = i1.meta.balls + 1;                       // the range table has an unused index 0
  const b = Math.min(Math.max(Math.round(ballsRemaining), 0), i1.meta.balls);
  const bin = rrBin(format, score, ballsRemaining, i1.meta.balls);
  const idx = ((bin * 10 + wk) * nb + b) * 2;
  const view = new Int16Array(i1.range.buffer, i1.range.byteOffset, i1.range.byteLength / 2);
  return [score + view[idx], score + view[idx + 1]];
}

export function lookup(format, { runsRequired, ballsRemaining, wickets, target }) {
  const t = cache.tables?.[format];
  if (!t) return null;
  const { bytes, targets, run_step: step, balls: nB, max_runs: maxRuns, nR } = t;
  const rr = Math.min(Math.max(runsRequired, 0), maxRuns);
  const br = Math.min(Math.max(ballsRemaining, 1), nB);
  const wk = Math.min(Math.max(Math.round(wickets), 0), 9);

  const ti = clampIndex((target - targets[0]) / (targets[1] - targets[0]), targets.length);
  const ri = clampIndex(rr / step, nR);
  const bi = clampIndex(br - 1, nB);

  const t0 = Math.floor(ti), t1 = Math.min(t0 + 1, targets.length - 1), ft = ti - t0;
  const r0 = Math.floor(ri), r1 = Math.min(r0 + 1, nR - 1), fr = ri - r0;
  const b0 = Math.floor(bi), b1 = Math.min(b0 + 1, nB - 1), fb = bi - b0;

  const at = (tt, rr2, bb) => bytes[(((tt * nR + rr2) * nB + bb) * 10) + wk] / 255;
  const c00 = at(t0, r0, b0) * (1 - fr) + at(t0, r1, b0) * fr;
  const c01 = at(t0, r0, b1) * (1 - fr) + at(t0, r1, b1) * fr;
  const c10 = at(t1, r0, b0) * (1 - fr) + at(t1, r1, b0) * fr;
  const c11 = at(t1, r0, b1) * (1 - fr) + at(t1, r1, b1) * fr;
  const low = c00 * (1 - fb) + c01 * fb;
  const high = c10 * (1 - fb) + c11 * fb;
  return Math.min(0.99, Math.max(0.01, low * (1 - ft) + high * ft));
}

function clampIndex(v, n) {
  return Math.min(Math.max(v, 0), n - 1);
}
