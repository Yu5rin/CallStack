/**
 * Haas-ja v1.5（haas-gguf --live-stdin）によるライブ文字起こし。日本語専用・実験的。
 *
 * haas-gguf は別プロセスなので、そのまま child_process で起動する。
 * 音声を送るたびに「確定テキスト<TAB>下書き」が1行返る。下書きは発話全体を読み直すため、
 * 送る間隔を計算時間に合わせて空け、PC を重くしないようにする（haasLiveLogic.ts）。
 * 公開している関数の形は vosk.ts のライブ認識に合わせている。
 */
import { ChildProcess, spawn } from 'node:child_process';
import os from 'node:os';
import { resolveHaasBin, HAAS_MISSING_MESSAGE } from './haas';
import { createLineReader, isIllegalInstruction } from './haasUtil';
import {
  LIVE_SAMPLE_RATE, PhraseTracker, SendPacer, SpeechSpan, encodeLiveFrame, liveThreadCount,
  newCommittedText, parseLiveLine,
} from './haasLiveLogic';
import { getModelPath, isModelDownloaded } from './whisperModels';
import { logInfo } from './log';
import type { LiveHandlers, LiveTail } from './vosk';

const READY_TIMEOUT_MS = 2 * 60 * 1000;
const STOP_TIMEOUT_MS = 15 * 1000;
/** 返事がこれだけ来なければ固まったとみなす */
const STALL_TIMEOUT_MS = 3 * 60 * 1000;

interface Session {
  handlers: LiveHandlers;
  proc: ChildProcess | null;
  pacer: SendPacer;
  tracker: PhraseTracker;
  ready: boolean;
  /** stop / shutdown / 置き換えを始めた（以後の終了は異常扱いしない） */
  ending: boolean;
  committed: string;
  draft: string;
  draftShown: boolean;
  lastEndSec: number;
  /** 区切り終わって、まだ本文を受け取っていない発話 */
  spans: SpeechSpan[];
  /** 本文なしで捨てた直近の発話（区切りのずれに備える） */
  dropped: SpeechSpan | null;
  /** 終了処理中に確定した本文（末尾としてまとめて返す） */
  tail: string[];
  gotFinal: boolean;
  sendTimer: NodeJS.Timeout | null;
  stallTimer: NodeJS.Timeout | null;
  statTimer: NodeJS.Timeout | null;
  onClose: (() => void) | null;
  sentSamples: number;
  replies: number;
  computeSec: number;
  stderr: string;
}

let current: Session | null = null;
/** 起動中のプロセスすべて（終了処理中のものを含む） */
const processes = new Set<ChildProcess>();

function clearTimers(s: Session): void {
  if (s.sendTimer) clearTimeout(s.sendTimer);
  if (s.stallTimer) clearTimeout(s.stallTimer);
  if (s.statTimer) clearInterval(s.statTimer);
  s.sendTimer = s.stallTimer = s.statTimer = null;
}

function abort(s: Session): void {
  s.ending = true;
  clearTimers(s);
  s.proc?.kill();
}

function summary(s: Session): string {
  const avg = s.replies ? Math.round((s.computeSec / s.replies) * 1000) : 0;
  return `audio=${(s.sentSamples / LIVE_SAMPLE_RATE).toFixed(1)}s avgCompute=${avg}ms interval=${s.pacer.intervalSec.toFixed(2)}s`;
}

/** 認識プロセスを起動し、モデルを読み込み終えたら解決する */
export async function startLive(handlers: LiveHandlers): Promise<void> {
  if (current) abort(current);
  const s: Session = {
    handlers, proc: null, pacer: new SendPacer(), tracker: new PhraseTracker(), ready: false, ending: false,
    committed: '', draft: '', draftShown: false, lastEndSec: 0, spans: [], dropped: null, tail: [],
    gotFinal: false, sendTimer: null, stallTimer: null, statTimer: null, onClose: null,
    sentSamples: 0, replies: 0, computeSec: 0, stderr: '',
  };
  current = s;
  const cancelled = new Error('ライブ文字起こしの開始を取り消しました');
  const fail = (message: string): never => {
    if (current === s) current = null;
    throw new Error(message);
  };

  const bin = await resolveHaasBin();
  if (!bin) fail(HAAS_MISSING_MESSAGE);
  if (!(await isModelDownloaded('haas-ja-v1.5'))) {
    fail('Haas-ja のモデルがありません。設定 → 文字起こし → ライブ文字起こしからダウンロードしてください。');
  }
  if (s.ending) throw cancelled;
  const modelPath = getModelPath('haas-ja-v1.5');
  const threads = liveThreadCount(os.cpus()?.length ?? 4);
  const startedAt = Date.now();
  logInfo('haas-live', `starting (threads=${threads})`);

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(
      bin!,
      ['-m', modelPath, '--live-stdin', '--method', 'draft', '--backend', 'cpu', '-t', String(threads)],
      { windowsHide: true },
    );
    s.proc = proc;
    processes.add(proc);
    // 通話アプリの邪魔をしないよう優先度を下げる（できなくても続ける）
    try {
      if (proc.pid) os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch { /* 無視 */ }

    const readyTimer = setTimeout(() => {
      reject(new Error('Haas-ja の準備がタイムアウトしました'));
      abort(s);
    }, READY_TIMEOUT_MS);
    const reader = createLineReader((line) => {
      if (!s.ready) {
        if (line !== 'READY') return;
        clearTimeout(readyTimer);
        s.ready = true;
        logInfo('haas-live', `ready in ${Date.now() - startedAt}ms`);
        s.statTimer = setInterval(() => logInfo('haas-live', summary(s)), 60 * 1000);
        resolve();
        return;
      }
      onLine(s, line);
    });
    proc.stdout!.on('data', (d: Buffer) => reader.push(d));
    proc.stderr!.on('data', (d) => { s.stderr = (s.stderr + d.toString()).slice(-2000); });
    // プロセスが先に終わると書き込みが EPIPE になる。終了は close で扱う
    proc.stdin!.on('error', () => {});

    const closed = (code: number | null, signal: string | null): void => {
      if (!processes.delete(proc)) return;
      clearTimeout(readyTimer);
      clearTimers(s);
      reader.end();
      s.onClose?.();
      if (s.ending) {
        reject(cancelled);
        return;
      }
      // ログには認識結果（stdout）もユーザー名を含むパスも残さない
      const detail = s.stderr.split(modelPath).join('<model>').split(os.homedir()).join('<home>').slice(-500);
      logInfo('haas-live', `exited unexpectedly code=${code} signal=${signal} stderr=${detail}`);
      if (current === s) current = null;
      // 出ていた下書きは確定にして、暫定の文字起こしに残す
      if (s.ready && s.draft) s.handlers.onSegment({ text: s.draft, final: true, ...spanForText(s) });
      const message = isIllegalInstruction(code, signal)
        ? 'この PC の CPU は AVX2 に対応していないため、Haas-ja は使えません。設定でライブ文字起こしを Vosk にしてください。'
        : 'Haas-ja の認識プログラムが途中で終了しました。続くようなら、設定でライブ文字起こしを Vosk にしてください。';
      if (s.ready) s.handlers.onError(message);
      else reject(new Error(message));
    };
    proc.on('close', closed);
    proc.on('error', (err) => {
      logInfo('haas-live', `process error: ${(err as NodeJS.ErrnoException).code ?? err.name}`);
      closed(null, null);
    });
  }).catch((err) => {
    if (current === s) current = null;
    throw err;
  });
  pump(s);
}

/** 貯まっている音声を、送ってよければ送る */
function pump(s: Session): void {
  if (!s.ready || s.ending || !s.proc) return;
  if (s.sendTimer) {
    clearTimeout(s.sendTimer);
    s.sendTimer = null;
  }
  const now = performance.now();
  const frame = s.pacer.take(now);
  if (frame) {
    send(s, frame);
    s.stallTimer = setTimeout(() => {
      logInfo('haas-live', 'no reply — killing');
      s.proc?.kill();
    }, STALL_TIMEOUT_MS);
  } else if (!s.pacer.busy && s.pacer.pendingSamples > 0) {
    const wait = s.pacer.waitMs(now);
    if (wait > 0) s.sendTimer = setTimeout(() => pump(s), wait);
  }
}

function send(s: Session, frame: Int16Array): void {
  s.tracker.push(frame);
  s.spans.push(...s.tracker.takeClosed());
  s.sentSamples += frame.length;
  s.proc!.stdin!.write(encodeLiveFrame(frame));
}

/** 受け取った本文の時刻。区切り終わった発話の範囲を使い、前の区切りより戻らないようにする */
function spanForText(s: Session): SpeechSpan {
  const spans = s.spans.splice(0);
  let span: SpeechSpan;
  if (spans.length > 0) {
    span = { startSec: spans[0].startSec, endSec: spans[spans.length - 1].endSec };
  } else {
    span = s.dropped ?? { startSec: s.tracker.openStartSec() ?? s.lastEndSec, endSec: s.tracker.positionSec };
  }
  s.dropped = null;
  const startSec = Math.max(s.lastEndSec, span.startSec);
  const endSec = Math.max(startSec, span.endSec);
  s.lastEndSec = endSec;
  return { startSec, endSec };
}

function onLine(s: Session, line: string): void {
  const msg = parseLiveLine(line);
  const added = newCommittedText(s.committed, msg.committed);
  s.committed = msg.committed;
  if (msg.type === 'final') {
    s.gotFinal = true;
    s.draft = '';
    if (added) s.tail.push(added);
    return;
  }
  s.draft = msg.draft;
  if (s.stallTimer) {
    clearTimeout(s.stallTimer);
    s.stallTimer = null;
  }
  if (s.pacer.busy) {
    s.computeSec += s.pacer.reply(performance.now());
    s.replies += 1;
  }
  if (s.ending) {
    if (added) s.tail.push(added);
    return;
  }
  if (added) {
    s.handlers.onSegment({ text: added, final: true, ...spanForText(s) });
    s.draftShown = false;   // 確定を送ると画面側の下書きは消える
  } else if (s.spans.length > 0) {
    // 本文が出なかった区切り
    s.dropped = s.spans[s.spans.length - 1];
    s.spans = [];
  }
  if (msg.draft || s.draftShown) {
    const startSec = Math.max(s.lastEndSec, s.tracker.openStartSec() ?? s.tracker.positionSec);
    s.handlers.onSegment({
      text: msg.draft, final: false, startSec, endSec: Math.max(startSec, s.tracker.positionSec),
    });
    s.draftShown = msg.draft !== '';
  }
  pump(s);
}

/** 16kHz/mono/Int16 PCM を投入する */
export function feedPcm(buf: Buffer): void {
  const s = current;
  if (!s || s.ending) return;
  // 受け取ったバッファは2バイト境界にあるとは限らないのでコピーする
  const samples = new Int16Array(buf.length >> 1);
  new Uint8Array(samples.buffer).set(buf.subarray(0, samples.length * 2));
  s.pacer.push(samples);
  pump(s);
}

/** 残りの音声を処理してプロセスを終え、まだ通知していない末尾の本文を返す */
export async function stopLive(): Promise<LiveTail | null> {
  const s = current;
  if (!s) return null;
  current = null;
  if (!s.ready || !s.proc || !processes.has(s.proc)) {
    abort(s);
    return null;
  }
  const stopAt = Date.now();
  s.ending = true;
  clearTimers(s);
  const closed = new Promise<void>((resolve) => { s.onClose = resolve; });
  for (const frame of s.pacer.takeAll()) send(s, frame);
  s.tracker.flush();
  s.spans.push(...s.tracker.takeClosed());
  s.proc.stdin!.end(Buffer.alloc(4));   // サンプル数 0 = 終了
  const timer = setTimeout(() => {
    logInfo('haas-live', 'stop timed out — killing');
    s.proc?.kill();
  }, STOP_TIMEOUT_MS);
  await closed;
  clearTimeout(timer);
  // 最後の行を受け取れなかったときは、下書きを残す
  if (!s.gotFinal && s.draft) s.tail.push(s.draft);
  logInfo('haas-live', `stopped in ${Date.now() - stopAt}ms (final=${s.gotFinal}) ${summary(s)}`);
  const text = s.tail.join('');
  if (!text) return { text: null, startSec: 0, endSec: 0 };
  return { text, ...spanForText(s) };
}

/** アプリ終了時: プロセスを残さない */
export function shutdownHaasLive(): void {
  if (current) abort(current);
  current = null;
  for (const p of processes) p.kill();
}
