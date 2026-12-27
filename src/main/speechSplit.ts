/**
 * 録音を発話の区切りに分けるロジック（Haas-ja の文字起こし用）。
 *
 * haas-gguf は時刻を出力しないため、こちらで音声を区切ってから認識させ、
 * 区切りの位置をそのままセグメントの時刻にする。
 *
 * 方針: 発話を落とさないことを最優先する（迷ったら含める）。
 * 外の世界に触れない。16kHz・モノラル・16bit の生サンプルを受け取るだけ。
 */

export const SAMPLE_RATE = 16000;
/** 音量を測る単位（20ms） */
export const FRAME_SAMPLES = 320;

const FRAMES_PER_SEC = SAMPLE_RATE / FRAME_SAMPLES;
/** これ以上の無音が続いたら区切る */
const SPLIT_SILENCE_FRAMES = Math.round(0.5 * FRAMES_PER_SEC);
/** 区切りの前後に足す余白 */
const PAD_SAMPLES = 0.2 * SAMPLE_RATE;
/** これより短い区切りは近くの区切りとまとめる */
const SHORT_SAMPLES = 3 * SAMPLE_RATE;
/** まとめるときに許す間の長さ */
const MERGE_GAP_SAMPLES = 1.5 * SAMPLE_RATE;
/** まとめた後の長さの上限 */
const MERGE_MAX_SAMPLES = 15 * SAMPLE_RATE;
/** 1区切りの上限。超える場合は静かな所で切る */
export const MAX_CLIP_SAMPLES = 28 * SAMPLE_RATE;
/** 認識に渡す最短の長さ */
export const MIN_CLIP_SAMPLES = 0.3 * SAMPLE_RATE;

/** 無音とみなすしきい値の下限・上限（dBFS） */
const THRESHOLD_MIN_DB = -70;
const THRESHOLD_MAX_DB = -35;
/** 雑音の床からこれだけ大きければ音があるとみなす */
const NOISE_MARGIN_DB = 8;
/** 大きい音（上位1%）からこれ以上小さくはしきい値を上げない */
const LOUD_MARGIN_DB = 12;
/** 完全な無音（デジタルゼロ）のフレームに割り当てる値 */
const ZERO_DB = -120;

export interface SampleRange {
  startSample: number;
  endSample: number;
}

export function frameCount(sampleCount: number): number {
  return Math.ceil(sampleCount / FRAME_SAMPLES);
}

/**
 * フレームごとの音量（dBFS）を out に書き込む。直流成分は差し引く。
 * 長い録音でも画面を固めないよう、呼び出し側が範囲を分けて呼べるようにしてある。
 */
export function computeFrameDb(samples: Int16Array, out: Float32Array, fromFrame: number, toFrame: number): void {
  for (let f = fromFrame; f < toFrame; f++) {
    const start = f * FRAME_SAMPLES;
    const end = Math.min(samples.length, start + FRAME_SAMPLES);
    let sum = 0;
    let sq = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sum += v;
      sq += v * v;
    }
    const n = end - start;
    const mean = sum / n;
    const variance = Math.max(0, sq / n - mean * mean);
    out[f] = variance > 0 ? Math.max(ZERO_DB, 10 * Math.log10(variance / (32768 * 32768))) : ZERO_DB;
  }
}

/** 録音全体の雑音の床に合わせて、音があるとみなすしきい値を決める */
function chooseThreshold(db: Float32Array): number {
  // 0.5dB 刻みのヒストグラムから百分位を求める（並べ替えをせず線形時間）
  const hist = new Uint32Array(241);
  let total = 0;
  for (let i = 0; i < db.length; i++) {
    if (db[i] <= -100) continue; // デジタル無音は雑音の床の推定に使わない
    hist[Math.min(240, Math.max(0, Math.round((db[i] + 120) * 2)))]++;
    total++;
  }
  if (total === 0) return THRESHOLD_MIN_DB;
  const percentile = (p: number): number => {
    const target = total * p;
    let acc = 0;
    for (let b = 0; b < hist.length; b++) {
      acc += hist[b];
      if (acc >= target) return b / 2 - 120;
    }
    return 0;
  };
  const t = Math.min(percentile(0.1) + NOISE_MARGIN_DB, percentile(0.99) - LOUD_MARGIN_DB);
  return Math.min(THRESHOLD_MAX_DB, Math.max(THRESHOLD_MIN_DB, t));
}

/** 音のあるフレームの並びを、0.5秒以上の無音で区切った範囲にする（単位はサンプル） */
function detectRegions(db: Float32Array, threshold: number, sampleCount: number): SampleRange[] {
  const regions: Array<{ first: number; last: number; active: number }> = [];
  for (let f = 0; f < db.length; f++) {
    if (db[f] <= threshold) continue;
    const cur = regions[regions.length - 1];
    if (cur && f - cur.last - 1 < SPLIT_SILENCE_FRAMES) {
      cur.last = f;
      cur.active++;
    } else {
      regions.push({ first: f, last: f, active: 1 });
    }
  }
  return regions
    // 前後から離れた 40ms 以下の単発音はクリック音とみなして捨てる
    .filter((r) => r.active > 2)
    .map((r) => ({
      startSample: r.first * FRAME_SAMPLES,
      endSample: Math.min(sampleCount, (r.last + 1) * FRAME_SAMPLES),
    }));
}

/** 上限を超える範囲を、後半でいちばん静かな所で切る */
function splitLong(r: SampleRange, db: Float32Array, out: SampleRange[]): void {
  let start = r.startSample;
  while (r.endSample - start > MAX_CLIP_SAMPLES) {
    // 残りが短くなりすぎないよう、末尾の 3 秒手前までを候補にする
    const lo = Math.ceil((start + MAX_CLIP_SAMPLES / 2) / FRAME_SAMPLES);
    const hi = Math.floor(Math.min(start + MAX_CLIP_SAMPLES, r.endSample - SHORT_SAMPLES) / FRAME_SAMPLES);
    let best = hi;
    let bestLevel = Infinity;
    for (let f = lo; f <= hi; f++) {
      // 前後 100ms をならして、息継ぎのような一定の長さのある静けさを選ぶ
      let level = 0;
      for (let k = -5; k <= 5; k++) level += db[Math.min(db.length - 1, Math.max(0, f + k))];
      if (level < bestLevel) {
        bestLevel = level;
        best = f;
      }
    }
    const cut = best * FRAME_SAMPLES;
    out.push({ startSample: start, endSample: cut });
    start = cut;
  }
  out.push({ startSample: start, endSample: r.endSample });
}

/** 発話が検出できないときの保険: 全体を一定の長さに分ける */
function fixedWindows(sampleCount: number): SampleRange[] {
  const out: SampleRange[] = [];
  for (let start = 0; start < sampleCount; start += MERGE_MAX_SAMPLES) {
    out.push({ startSample: start, endSample: Math.min(sampleCount, start + MERGE_MAX_SAMPLES) });
  }
  const last = out[out.length - 1];
  if (out.length > 1 && last.endSample - last.startSample < SHORT_SAMPLES) {
    out.pop();
    out[out.length - 1].endSample = sampleCount;
  }
  return out;
}

/** computeFrameDb の結果から区切りを決める */
export function rangesFromFrames(samples: Int16Array, db: Float32Array): SampleRange[] {
  const n = samples.length;
  if (n === 0 || !samples.some((v) => v !== 0)) return [];
  if (n <= MIN_CLIP_SAMPLES) return [{ startSample: 0, endSample: n }];

  const regions = detectRegions(db, chooseThreshold(db), n);
  if (regions.length === 0) return fixedWindows(n);

  // 余白を足す（隣とは重ならないようにする）
  const padded = regions.map((r, i) => {
    const prevEnd = i > 0 ? regions[i - 1].endSample : 0;
    const nextStart = i < regions.length - 1 ? regions[i + 1].startSample : n;
    const before = i > 0 ? Math.floor((r.startSample - prevEnd) / 2) : r.startSample;
    const after = i < regions.length - 1 ? Math.floor((nextStart - r.endSample) / 2) : n - r.endSample;
    return {
      startSample: r.startSample - Math.min(PAD_SAMPLES, before),
      endSample: r.endSample + Math.min(PAD_SAMPLES, after),
    };
  });

  const limited: SampleRange[] = [];
  for (const r of padded) splitLong(r, db, limited);

  // 短い区切りは近くの区切りとまとめる
  const merged: SampleRange[] = [];
  for (const r of limited) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && (prev.endSample - prev.startSample < SHORT_SAMPLES || r.endSample - r.startSample < SHORT_SAMPLES)
      && r.startSample - prev.endSample <= MERGE_GAP_SAMPLES
      && r.endSample - prev.startSample <= MERGE_MAX_SAMPLES
    ) {
      prev.endSample = r.endSample;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/** 録音全体を発話の区切りに分ける */
export function splitSpeech(samples: Int16Array): SampleRange[] {
  const db = new Float32Array(frameCount(samples.length));
  computeFrameDb(samples, db, 0, db.length);
  return rangesFromFrames(samples, db);
}
