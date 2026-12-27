/**
 * Haas-ja ライブ文字起こしで使う、外の世界に触れない部品
 * （送る間隔の調整・出力行の解釈・確定テキストの差分・発話の開始と終了の追跡）。
 */

export const LIVE_SAMPLE_RATE = 16000;
/** haas-gguf が無音かどうかを判断する単位（0.1 秒） */
const VAD_FRAME = 1600;
/** 1回に送る最大の長さ（haas-gguf の上限は 60 秒） */
export const MAX_SEND_SAMPLES = 30 * LIVE_SAMPLE_RATE;
/** これより短い音声は送らずに貯める */
const MIN_SEND_SAMPLES = VAD_FRAME;
export const MIN_INTERVAL_SEC = 0.6;
export const MAX_INTERVAL_SEC = 4;

/** 使うスレッド数。会話中なので論理コアの半分程度に抑える */
export function liveThreadCount(cores: number): number {
  return Math.min(8, Math.max(2, Math.floor(cores / 2)));
}

/** 次に送るまでの間隔。計算が占める割合がおおむね 1/3 以下になるようにする */
export function sendIntervalSec(computeSec: number): number {
  return Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, computeSec * 3));
}

/**
 * 音声をいつ・どれだけ送るかを決める。
 * 返事を待っているのは常に1回分だけで、その間の音声は貯める（捨てない）。
 * 時刻はミリ秒で外から渡す。
 */
export class SendPacer {
  private chunks: Int16Array[] = [];
  private pending = 0;
  private sentAt: number | null = null;
  private inFlight = false;
  private computeSec: number | null = null;

  push(samples: Int16Array): void {
    if (samples.length === 0) return;
    this.chunks.push(samples);
    this.pending += samples.length;
  }

  get pendingSamples(): number { return this.pending; }
  get busy(): boolean { return this.inFlight; }
  get intervalSec(): number { return sendIntervalSec(this.computeSec ?? 0); }

  /** いま送るべき音声。まだ送らないときは null */
  take(now: number): Int16Array | null {
    if (this.inFlight || this.pending < MIN_SEND_SAMPLES || this.waitMs(now) > 0) return null;
    this.sentAt = now;
    this.inFlight = true;
    return this.cut(MAX_SEND_SAMPLES);
  }

  /** 次に送れるまでの残り時間 */
  waitMs(now: number): number {
    if (this.sentAt === null) return 0;
    return Math.max(0, this.sentAt + this.intervalSec * 1000 - now);
  }

  /** 返事が届いた。かかった秒数を返す */
  reply(now: number): number {
    if (!this.inFlight || this.sentAt === null) return 0;
    this.inFlight = false;
    const sec = Math.max(0, (now - this.sentAt) / 1000);
    // 重くなったときはすぐ間隔を空け、軽くなったときはゆっくり戻す
    const weight = this.computeSec !== null && sec > this.computeSec ? 0.6 : 0.3;
    this.computeSec = this.computeSec === null ? sec : this.computeSec + (sec - this.computeSec) * weight;
    return sec;
  }

  /** 終了時: 貯まっている音声をすべて取り出す */
  takeAll(): Int16Array[] {
    const out: Int16Array[] = [];
    while (this.pending > 0) out.push(this.cut(MAX_SEND_SAMPLES));
    return out;
  }

  private cut(max: number): Int16Array {
    const out = new Int16Array(Math.min(max, this.pending));
    let at = 0;
    while (at < out.length) {
      const head = this.chunks[0];
      const n = Math.min(head.length, out.length - at);
      out.set(head.subarray(0, n), at);
      at += n;
      if (n === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(n);
    }
    this.pending -= out.length;
    return out;
  }
}

/** haas-gguf に送る1回分（uint32 サンプル数 + float32 PCM。リトルエンディアン） */
export function encodeLiveFrame(samples: Int16Array): Buffer {
  const buf = Buffer.alloc(4 + samples.length * 4);
  buf.writeUInt32LE(samples.length, 0);
  for (let i = 0; i < samples.length; i++) buf.writeFloatLE(samples[i] / 32768, 4 + i * 4);
  return buf;
}

export type LiveLine =
  | { type: 'progress'; committed: string; draft: string }
  | { type: 'final'; committed: string };

/** 出力1行を解釈する。音声を送るたびの行は「確定<TAB>下書き」、最後の行はタブなしの全文 */
export function parseLiveLine(line: string): LiveLine {
  const tab = line.indexOf('\t');
  if (tab < 0) return { type: 'final', committed: line };
  return { type: 'progress', committed: line.slice(0, tab), draft: line.slice(tab + 1).trim() };
}

/** 累積の確定テキストから、新しく増えた部分を取り出す */
export function newCommittedText(prev: string, next: string): string {
  if (next.startsWith(prev)) return next.slice(prev.length).trim();
  // 通常は起きない。前に出した分をもう一度出さないようにする
  if (prev.includes(next)) return '';
  if (prev && next && prev[0] !== next[0]) return next.trim();
  return next.slice(prev.length).trim();
}

export interface SpeechSpan {
  startSec: number;
  endSec: number;
}

// haas-gguf（live.cpp）の区切り方の既定値に合わせる
const PAUSE = 1.0 * LIVE_SAMPLE_RATE;
const MAX_PHRASE = 14 * LIVE_SAMPLE_RATE;
const CUT_SEARCH = 3 * LIVE_SAMPLE_RATE;
const MIN_AUDIO = 0.8 * LIVE_SAMPLE_RATE;
const MIN_SPEECH = 0.3 * LIVE_SAMPLE_RATE;
const FLOOR_SPAN = 10 * LIVE_SAMPLE_RATE;
const FLOOR_MARGIN_DB = 6;
const QUIET_DB = -70;
const LOUD_DB = 20 * Math.log10(0.012);

/**
 * haas-gguf は時刻を出力しないため、同じ音声を同じ基準（音量の無音判定）で区切って
 * 発話の開始と終了の位置を追う。音声そのものは持たない。
 */
export class PhraseTracker {
  private rest: number[] = [];
  private levels: Array<[number, number]> = [];
  private levelSamples = 0;
  /** 区切っている途中の発話の、0.1 秒ごとの音量 */
  private frames: Array<{ energy: number; audible: boolean }> = [];
  private length = 0;
  private speech = 0;
  private silence = 0;
  private received = 0;
  private start = 0;
  private closed: SpeechSpan[] = [];

  push(samples: Int16Array): void {
    let energy = 0;
    let n = this.rest.length;
    for (const v of this.rest) energy += v * v;
    let from = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i] / 32768;
      energy += x * x;
      if (++n === VAD_FRAME) {
        this.frame(energy, n);
        energy = 0;
        n = 0;
        from = i + 1;
        this.rest = [];
      }
    }
    for (let i = from; i < samples.length; i++) this.rest.push(samples[i] / 32768);
  }

  /** 音声の終わり: 残っている発話を閉じる */
  flush(): void {
    if (this.rest.length > 0) {
      this.frame(this.rest.reduce((a, v) => a + v * v, 0), this.rest.length);
      this.rest = [];
    }
    while (this.speech > 0) this.take();
  }

  /** 区切り終わった発話を取り出す */
  takeClosed(): SpeechSpan[] {
    return this.closed.splice(0);
  }

  /** 区切っている途中の発話の開始位置。発話がなければ null */
  openStartSec(): number | null {
    return this.length > 0 ? this.spanOf(this.frames.length, this.start + this.length).startSec : null;
  }

  get positionSec(): number {
    return (this.received + this.rest.length) / LIVE_SAMPLE_RATE;
  }

  private frame(energy: number, n: number): void {
    const rms = Math.sqrt(energy / n);
    const audible = 20 * Math.log10(Math.max(rms, 1e-10)) >= LOUD_DB;
    const silent = this.isSilent(rms, n);
    if (silent && this.speech === 0) {
      this.received += n;
      return;
    }
    if (this.length === 0) this.start = this.received;
    this.frames.push({ energy, audible });
    this.length += n;
    this.received += n;
    if (silent) {
      this.silence += n;
      // 短い雑音のあとの無音は発話とみなさない
      if (this.silence >= PAUSE && !this.readable()) this.reset(this.received);
    } else {
      this.silence = 0;
      this.speech += n;
    }
    if (this.length >= MAX_PHRASE || (this.readable() && this.silence >= PAUSE)) this.take();
  }

  private isSilent(rms: number, n: number): boolean {
    const level = 20 * Math.log10(Math.max(rms, 1e-10));
    this.levels.push([level, n]);
    this.levelSamples += n;
    while (this.levels.length > 1 && this.levelSamples - this.levels[0][1] >= FLOOR_SPAN) {
      this.levelSamples -= this.levels.shift()![1];
    }
    let floor = this.levels[0][0];
    for (const [l] of this.levels) floor = Math.min(floor, l);
    return level < Math.min(Math.max(floor + FLOOR_MARGIN_DB, QUIET_DB), LOUD_DB);
  }

  private readable(): boolean {
    return this.length >= MIN_AUDIO && this.speech >= MIN_SPEECH;
  }

  /**
   * 発話の先頭 count 個分の時刻。区切りの位置には小さな雑音や無音が含まれるため、
   * はっきり聞こえる音の最初と最後を使う（小さな声しかなければ区切りの位置）。
   */
  private spanOf(count: number, limit: number): SpeechSpan {
    let first = -1;
    let last = -1;
    for (let i = 0; i < count; i++) {
      if (!this.frames[i].audible) continue;
      if (first < 0) first = i;
      last = i;
    }
    const startSample = first < 0 ? this.start : this.start + first * VAD_FRAME;
    const endSample = last < 0 ? limit : Math.min(limit, this.start + (last + 1) * VAD_FRAME);
    return { startSec: startSample / LIVE_SAMPLE_RATE, endSec: endSample / LIVE_SAMPLE_RATE };
  }

  private take(): void {
    if (this.length < MAX_PHRASE) {
      this.closed.push(this.spanOf(this.frames.length, this.start + this.length - this.silence));
      this.reset(this.received);
      return;
    }
    // 長すぎる発話は、終わり 3 秒のうち一番静かなところで切る
    let best = Math.floor((MAX_PHRASE - CUT_SEARCH) / VAD_FRAME);
    for (let i = best; i < Math.min(this.frames.length, MAX_PHRASE / VAD_FRAME); i++) {
      if (this.frames[i].energy < this.frames[best].energy) best = i;
    }
    const at = best * VAD_FRAME + VAD_FRAME / 2;
    const cutAt = this.start + at;
    const rest = this.length - at;
    this.closed.push(this.spanOf(best + 1, cutAt));
    if (rest <= this.silence) {
      this.reset(this.received);
      return;
    }
    const silence = Math.min(this.silence, rest);
    this.frames = this.frames.slice(best + 1);
    this.start = cutAt;
    this.length = rest;
    this.silence = silence;
    this.speech = rest - silence;
  }

  private reset(start: number): void {
    this.frames = [];
    this.length = 0;
    this.speech = 0;
    this.silence = 0;
    this.start = start;
  }
}
