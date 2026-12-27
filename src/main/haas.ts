/**
 * Haas-ja v1.5（haas-gguf）による録音後の文字起こし。日本語専用。
 * haas-gguf は時刻を出力しないため、発話の区切りごとの WAV を作って認識させる。
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { app } from 'electron';
import { CallTranscript, TranscriptSegment, WhisperModel } from '../shared/types';
import { convertMp3ToWav16k } from './ffmpeg';
import { getModelPath } from './whisperModels';
import { logInfo } from './log';
import {
  MIN_CLIP_SAMPLES, SAMPLE_RATE, SampleRange, computeFrameDb, frameCount, rangesFromFrames,
} from './speechSplit';
import {
  clipFileName, createLineReader, encodeWav16kMono, isIllegalInstruction, makeBatches, parseHaasLine, parseWav16kMono,
} from './haasUtil';
import { diarize, DiarizeSetup } from './diarize';
import { assignSpeakers, cutRangesAtChanges, findSpeakerChanges, ProgressStage, SpeakerTurn } from './diarizeUtil';
import { TranscriptionCancelledError } from './transcriptionErrors';

type CancelToken = { cancelled: boolean; kill: (() => void) | null };

interface Clip {
  name: string;
  start: number;
  end: number;
  seconds: number;
}

export const HAAS_MISSING_MESSAGE =
  'Haas-ja の文字起こしエンジン（haas-gguf）が見つかりません。\n'
  + 'アプリを入れ直すか、設定で whisper のモデルを選んでください。';

/** 同梱の haas-gguf の場所を返す。見つからなければ null */
export async function resolveHaasBin(): Promise<string | null> {
  const exeName = process.platform === 'win32' ? 'haas-gguf.exe' : 'haas-gguf';
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'haas')
    : path.join(__dirname, '..', '..', 'resources', 'haas');
  const candidates = [path.join(base, exeName)];
  // 環境変数での上書き（開発用）。作業フォルダを変えて起動するので絶対パスにする
  const envPath = process.env.CALLSTACK_HAAS_BIN;
  if (envPath) candidates.push(path.resolve(envPath));
  for (const bin of candidates) {
    try {
      await fs.access(bin);
      return bin;
    } catch { /* 次の候補へ */ }
  }
  return null;
}

export async function transcribeWithHaas(
  opts: { audioPath: string; model: WhisperModel; diar?: DiarizeSetup | null },
  onProgress?: (stage: ProgressStage, percent: number) => void,
  cancelToken?: CancelToken,
): Promise<CallTranscript> {
  const bin = await resolveHaasBin();
  if (!bin) throw new Error(HAAS_MISSING_MESSAGE);
  const modelPath = getModelPath(opts.model);
  const workDir = await fs.mkdtemp(path.join(app.getPath('temp'), 'tts-haas-'));
  const throwIfCancelled = (): void => {
    if (cancelToken?.cancelled) throw new TranscriptionCancelledError();
  };

  try {
    onProgress?.('convert', 0);
    const wavPath = path.join(workDir, 'input.wav');
    try {
      await convertMp3ToWav16k(opts.audioPath, wavPath, cancelToken);
    } catch (err) {
      throwIfCancelled();
      throw err;
    }
    throwIfCancelled();

    // 話者の交代で区切り直すため、区切る前に話者を調べる
    const speakers = opts.diar
      ? await diarize(opts.diar, wavPath, (p) => onProgress?.('speakers', p), cancelToken)
      : null;
    throwIfCancelled();
    onProgress?.('transcribe', 0);

    const clips = await writeClips(wavPath, workDir, speakers?.turns ?? [], throwIfCancelled);
    await fs.unlink(wavPath).catch(() => {});

    const totalSec = clips.reduce((sum, c) => sum + c.seconds, 0);
    const texts = new Map<string, string>();
    let doneSec = 0;
    for (const batch of makeBatches(clips)) {
      throwIfCancelled();
      await runHaas(bin, modelPath, workDir, batch, (clip, text) => {
        texts.set(clip.name, text);
        doneSec += clip.seconds;
        onProgress?.('transcribe', Math.min(100, Math.round((doneSec / totalSec) * 100)));
      }, cancelToken);
    }
    throwIfCancelled();

    const segments: TranscriptSegment[] = clips
      .map((c) => ({ start: c.start, end: c.end, text: texts.get(c.name) ?? '' }))
      .filter((s) => s.text !== '');
    return {
      text: segments.map((s) => s.text).join('\n'),
      language: 'ja',
      model: opts.model,
      createdAt: new Date().toISOString(),
      segments: speakers ? assignSpeakers(segments, speakers.turns) : segments,
      speakerNote: speakers?.note,
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/** WAV を読み、発話の区切りごとのファイルを workDir に書き出す */
async function writeClips(
  wavPath: string,
  workDir: string,
  turns: SpeakerTurn[],
  throwIfCancelled: () => void,
): Promise<Clip[]> {
  // サンプルは読み込んだバッファをそのまま参照する（長時間録音でもメモリを増やさない）
  const samples = parseWav16kMono(await fs.readFile(wavPath));
  const db = new Float32Array(frameCount(samples.length));
  const step = 30_000; // 10 分ぶんごとに処理を譲り、画面の固まりとキャンセルの遅れを防ぐ
  for (let f = 0; f < db.length; f += step) {
    throwIfCancelled();
    computeFrameDb(samples, db, f, Math.min(db.length, f + step));
    await new Promise((resolve) => setImmediate(resolve));
  }
  const ranges: SampleRange[] = cutRangesAtChanges(rangesFromFrames(samples, db), db, findSpeakerChanges(turns));
  const clips: Clip[] = [];
  for (let i = 0; i < ranges.length; i++) {
    throwIfCancelled();
    const { startSample, endSample } = ranges[i];
    const name = clipFileName(i);
    await fs.writeFile(
      path.join(workDir, name),
      encodeWav16kMono(samples.subarray(startSample, endSample), MIN_CLIP_SAMPLES),
    );
    clips.push({
      name,
      start: startSample / SAMPLE_RATE,
      end: endSample / SAMPLE_RATE,
      seconds: (endSample - startSample) / SAMPLE_RATE,
    });
  }
  return clips;
}

/** haas-gguf を1回起動し、1ファイル認識されるたびに onText を呼ぶ */
function runHaas(
  bin: string,
  modelPath: string,
  workDir: string,
  batch: Clip[],
  onText: (clip: Clip, text: string) => void,
  cancelToken?: CancelToken,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancelToken?.cancelled) {
      reject(new TranscriptionCancelledError());
      return;
    }
    const threads = Math.max(1, Math.min(16, os.cpus()?.length ?? 4));
    const args = ['-m', modelPath, '--backend', 'cpu', '-t', String(threads)];
    for (const c of batch) args.push('-f', c.name);

    const proc = spawn(bin, args, { cwd: workDir, windowsHide: true });
    if (cancelToken) cancelToken.kill = () => proc.kill();

    const names = batch.map((c) => c.name);
    const pending = new Map(batch.map((c) => [c.name, c]));
    const reader = createLineReader((line) => {
      const parsed = parseHaasLine(line, names);
      const clip = parsed && pending.get(parsed.name);
      if (!parsed || !clip) return;
      pending.delete(parsed.name);
      onText(clip, parsed.text);
    });

    let stderr = '';
    // ストール監視: 出力が 10 分止まったらハングとみなして中断する
    let stalled = false;
    let stallTimer = setTimeout(onStall, 10 * 60 * 1000);
    function onStall() { stalled = true; proc.kill(); }
    function resetStall() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(onStall, 10 * 60 * 1000);
    }
    proc.stdout.on('data', (d: Buffer) => { resetStall(); reader.push(d); });
    proc.stderr.on('data', (d) => {
      resetStall();
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      clearTimeout(stallTimer);
      if (cancelToken) cancelToken.kill = null;
      logInfo('haas', `spawn failed: ${(err as NodeJS.ErrnoException).code ?? err.name}`);
      reject(new Error('Haas-ja の文字起こしエンジンを起動できませんでした。セキュリティソフトに止められていないか確認してください。'));
    });
    proc.on('close', (code, signal) => {
      clearTimeout(stallTimer);
      if (cancelToken) cancelToken.kill = null;
      if (cancelToken?.cancelled) {
        reject(new TranscriptionCancelledError());
        return;
      }
      reader.end();
      if (!stalled && code === 0 && pending.size === 0) {
        resolve();
        return;
      }
      // ログには認識結果（stdout）もユーザー名を含むパスも残さない
      const detail = stderr
        .split(modelPath).join('<model>')
        .split(workDir).join('<tmp>')
        .split(os.homedir()).join('<home>')
        .slice(-500);
      logInfo('haas', `failed code=${code} signal=${signal} stalled=${stalled} missing=${pending.size}/${batch.length} stderr=${detail}`);
      if (stalled) {
        reject(new Error('Haas-ja の文字起こしが応答しないため中断しました。再度お試しください。'));
      } else if (isIllegalInstruction(code, signal)) {
        reject(new Error(
          'この PC の CPU は AVX2 に対応していないため、Haas-ja は使えません。\n設定で whisper のモデルを選んでください。',
        ));
      } else if (code === 0) {
        reject(new Error('Haas-ja の文字起こし結果の一部を受け取れませんでした。再度お試しください。'));
      } else {
        reject(new Error(
          'Haas-ja の文字起こしに失敗しました。モデルを削除して再ダウンロードするか、whisper のモデルをお試しください。\n'
          + `（詳細はログの app.log を参照してください。終了コード: ${code ?? signal}）`,
        ));
      }
    });
  });
}
