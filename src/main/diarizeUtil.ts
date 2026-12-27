/**
 * 話者識別で使う、外の世界に触れない部品
 * （エンジンの出力の解釈・話者の交代の判定・区切り直し・割り当て・番号の振り直し・進み具合の配分）。
 */
import { FRAME_SAMPLES, MIN_CLIP_SAMPLES, SAMPLE_RATE, type SampleRange } from './speechSplit.ts';
import type { TranscriptSegment } from '../shared/types';

/** エンジンが返す発話の区間。秒。話者は1始まりの番号で、区間は話者の間で重なる */
export interface SpeakerTurn {
  start: number;
  end: number;
  speaker: number;
}

/** 交代とみなすのに、前後の話者がそれぞれ1人で話していないといけない長さ（秒） */
const MIN_RUN_SEC = 1.0;
/** 区切る位置は、交代の時刻からこの幅の中で選ぶ（秒） */
const CUT_SEARCH_SEC = 0.3;
/** 交代が区切りの端からこの近さなら、すでに切れているとみなす（切ると端切れができる） */
const EDGE_SEC = 0.5;

/** エンジンの標準出力（JSON）を読む。形が違えば例外 */
export function parseDiarizeJson(stdout: string): SpeakerTurn[] {
  const bad = (): never => {
    throw new Error('話者識別の結果を読み取れませんでした');
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return bad();
  }
  const list = (parsed as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(list)) return bad();
  return list.map((item) => {
    const t = (item ?? {}) as Partial<Record<keyof SpeakerTurn, unknown>>;
    const { start, end, speaker } = t;
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(speaker)) return bad();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return bad();
    return { start, end, speaker: speaker as number };
  });
}

interface Solo {
  start: number;
  end: number;
  speaker: number;
}

/** ちょうど1人だけが話している区間（重なっている所と無音は除く） */
function soloIntervals(turns: readonly SpeakerTurn[]): Solo[] {
  const edges = turns
    .flatMap((t) => [
      { at: t.start, speaker: t.speaker, delta: 1 },
      { at: t.end, speaker: t.speaker, delta: -1 },
    ])
    .sort((a, b) => a.at - b.at);
  const active = new Map<number, number>();
  const out: Solo[] = [];
  let prev = 0;
  for (const e of edges) {
    if (active.size === 1 && e.at > prev) {
      out.push({ start: prev, end: e.at, speaker: active.keys().next().value as number });
    }
    const n = (active.get(e.speaker) ?? 0) + e.delta;
    if (n > 0) active.set(e.speaker, n);
    else active.delete(e.speaker);
    prev = e.at;
  }
  return out;
}

/**
 * 明らかな話者の交代の時刻（秒）。
 * 1人で話している長さが前後とも 1 秒以上の所だけを返す。
 * 短い相づちや、相手の話に重なっただけの発話は交代にしない。
 */
export function findSpeakerChanges(turns: readonly SpeakerTurn[]): number[] {
  type Run = Solo & { talked: number };
  const runs: Run[] = [];
  const join = (a: Run, b: Run): void => {
    a.end = b.end;
    a.talked += b.talked;
  };
  for (const s of soloIntervals(turns)) {
    const run: Run = { ...s, talked: s.end - s.start };
    const last = runs[runs.length - 1];
    if (last && last.speaker === run.speaker) join(last, run);
    else runs.push(run);
  }
  // 短いまとまりは、いちばん短いものから外し、隣が同じ話者になればつなぐ
  for (;;) {
    let shortest = -1;
    for (let i = 0; i < runs.length; i++) {
      if (runs[i].talked < MIN_RUN_SEC && (shortest < 0 || runs[i].talked < runs[shortest].talked)) shortest = i;
    }
    if (shortest < 0) break;
    runs.splice(shortest, 1);
    const before = runs[shortest - 1];
    const after = runs[shortest];
    if (before && after && before.speaker === after.speaker) {
      join(before, after);
      runs.splice(shortest, 1);
    }
  }
  return runs.slice(1).map((r, i) => (runs[i].end + r.start) / 2);
}

/**
 * 発話の区切りを、話者が交代する所でもう一段切る。
 * 切る位置は交代の時刻の前後 0.3 秒でいちばん静かなフレーム。
 * 切った後の長さが認識に渡せる最短より短くなる所では切らない。
 */
export function cutRangesAtChanges(
  ranges: readonly SampleRange[],
  db: Float32Array,
  changes: readonly number[],
): SampleRange[] {
  const out: SampleRange[] = [];
  for (const range of ranges) {
    let start = range.startSample;
    for (const sec of changes) {
      const at = sec * SAMPLE_RATE;
      const margin = EDGE_SEC * SAMPLE_RATE;
      if (at - start <= margin || range.endSample - at <= margin) continue;
      const lo = Math.max(
        Math.ceil((at - CUT_SEARCH_SEC * SAMPLE_RATE) / FRAME_SAMPLES),
        Math.ceil((start + MIN_CLIP_SAMPLES) / FRAME_SAMPLES),
      );
      const hi = Math.min(
        Math.floor((at + CUT_SEARCH_SEC * SAMPLE_RATE) / FRAME_SAMPLES),
        Math.floor((range.endSample - MIN_CLIP_SAMPLES) / FRAME_SAMPLES),
        db.length - 1,
      );
      let best = -1;
      for (let f = lo; f <= hi; f++) {
        // 同じ静けさなら、交代の時刻に近い方にする
        if (
          best < 0 || db[f] < db[best]
          || (db[f] === db[best] && Math.abs(f * FRAME_SAMPLES - at) < Math.abs(best * FRAME_SAMPLES - at))
        ) best = f;
      }
      if (best < 0) continue;
      const cut = best * FRAME_SAMPLES;
      out.push({ startSample: start, endSample: cut });
      start = cut;
    }
    out.push({ startSample: start, endSample: range.endSample });
  }
  return out;
}

/** 区間と重なる時間がいちばん長い話者。重なりが無ければ undefined */
export function speakerFor(start: number, end: number, turns: readonly SpeakerTurn[]): number | undefined {
  const total = new Map<number, number>();
  for (const t of turns) {
    const overlap = Math.min(end, t.end) - Math.max(start, t.start);
    if (overlap > 0) total.set(t.speaker, (total.get(t.speaker) ?? 0) + overlap);
  }
  let best: number | undefined;
  for (const [speaker, sec] of total) {
    if (best === undefined || sec > total.get(best)! || (sec === total.get(best) && speaker < best)) best = speaker;
  }
  return best;
}

/** 各行に話者を付け、番号を最初に話した順（1始まり）に振り直す */
export function assignSpeakers(
  segments: readonly TranscriptSegment[],
  turns: readonly SpeakerTurn[],
): TranscriptSegment[] {
  const numbers = new Map<number, number>();
  return segments.map((s) => {
    const raw = speakerFor(s.start, s.end, turns);
    if (raw === undefined) return { ...s };
    if (!numbers.has(raw)) numbers.set(raw, numbers.size + 1);
    return { ...s, speaker: numbers.get(raw)! };
  });
}

export type ProgressStage = 'convert' | 'transcribe' | 'speakers';
/** 話者を分ける段階が、認識の前（Haas-ja）か後（whisper）か、無いか */
export type SpeakerPlan = 'none' | 'before' | 'after';

/** 段階ごとの進み具合（0-100）を、全体の進み具合にする。段階が進んでも戻らない */
export function overallProgress(stage: ProgressStage, percent: number, plan: SpeakerPlan): number {
  const p = Math.min(100, Math.max(0, percent));
  if (stage === 'convert') return 2;
  const span = (from: number, to: number): number => from + (p / 100) * (to - from);
  if (plan === 'before') return stage === 'speakers' ? span(2, 30) : span(30, 100);
  if (plan === 'after') return stage === 'speakers' ? span(90, 100) : span(2, 90);
  return span(2, 100);
}
