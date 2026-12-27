/**
 * 録音後の文字起こしに「誰が話したか」を付ける（NeMo-Speech.cpp の nemo-speech diarize）。
 * 失敗しても文字起こしは止めない。取り消しだけは呼び出し元へ伝える。
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { app } from 'electron';
import { getDiarModelPath, isDiarModelDownloaded } from './whisperModels';
import { logInfo } from './log';
import { parseDiarizeJson, type SpeakerTurn } from './diarizeUtil';
import { TranscriptionCancelledError } from './transcriptionErrors';

type CancelToken = { cancelled: boolean; kill: (() => void) | null };

/** 使うエンジンとモデル。engine が null のときは note の理由で分けられない */
export interface DiarizeSetup {
  engine: { bin: string; modelPath: string } | null;
  note?: string;
}

/** 見込みの処理時間（音声の長さに対する割合） */
const EXPECTED_RATIO = 0.05;
/** エンジンは途中経過を出さないので、長い録音では打ち切りまでの時間も延ばす */
const MIN_TIMEOUT_MS = 10 * 60 * 1000;
const TIMEOUT_RATIO = 0.5;

const ENGINE_MISSING_NOTE = '話者を分けるエンジンが見つからないため、話者は分けていません。アプリを入れ直してください。';

/** 同梱の nemo-speech の場所を返す。見つからなければ null */
export async function resolveDiarBin(): Promise<string | null> {
  const exeName = process.platform === 'win32' ? 'nemo-speech.exe' : 'nemo-speech';
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'diar')
    : path.join(__dirname, '..', '..', 'resources', 'diar');
  const candidates = [path.join(base, exeName)];
  // 環境変数での上書き（開発用）。作業フォルダを変えて起動するので絶対パスにする
  const envPath = process.env.CALLSTACK_DIAR_BIN;
  if (envPath) candidates.push(path.resolve(envPath));
  for (const bin of candidates) {
    try {
      await fs.access(bin);
      return bin;
    } catch { /* 次の候補へ */ }
  }
  return null;
}

/** 話者を分けるかどうか。設定が切か、モデルが無ければ null（何もしない） */
export async function prepareDiarize(enabled: boolean): Promise<DiarizeSetup | null> {
  if (!enabled || !(await isDiarModelDownloaded())) return null;
  const bin = await resolveDiarBin();
  if (!bin) {
    logInfo('diar', 'engine not found');
    return { engine: null, note: ENGINE_MISSING_NOTE };
  }
  return { engine: { bin, modelPath: getDiarModelPath() } };
}

/** 16kHz・モノラルの WAV を話者ごとの区間にする。失敗は note で返す */
export async function diarize(
  setup: DiarizeSetup,
  wavPath: string,
  onPercent: (percent: number) => void,
  cancelToken?: CancelToken,
): Promise<{ turns: SpeakerTurn[]; note?: string }> {
  if (!setup.engine) return { turns: [], note: setup.note };
  try {
    const audioSec = Math.max(0, (await fs.stat(wavPath)).size - 44) / 32000;
    const stdout = await runDiarize(setup.engine, wavPath, audioSec, onPercent, cancelToken);
    return { turns: parseDiarizeJson(stdout) };
  } catch (err) {
    if (err instanceof TranscriptionCancelledError || cancelToken?.cancelled) {
      throw new TranscriptionCancelledError();
    }
    logInfo('diar', `skipped: ${(err as Error).message}`);
    return { turns: [], note: `話者を分けられませんでした（${(err as Error).message}）。文字起こしはできています。` };
  }
}

function runDiarize(
  engine: { bin: string; modelPath: string },
  wavPath: string,
  audioSec: number,
  onPercent: (percent: number) => void,
  cancelToken?: CancelToken,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (cancelToken?.cancelled) {
      reject(new TranscriptionCancelledError());
      return;
    }
    const workDir = path.dirname(wavPath);
    const args = [
      'diarize', path.basename(wavPath), '-m', engine.modelPath,
      '--backend', 'cpu', '--preset', 'v3-offline', '--format', 'json',
    ];
    const proc = spawn(engine.bin, args, { cwd: workDir, windowsHide: true });
    if (cancelToken) cancelToken.kill = () => proc.kill();

    const startedAt = Date.now();
    const expectedMs = Math.max(2000, audioSec * EXPECTED_RATIO * 1000);
    onPercent(0);
    const ticker = setInterval(() => {
      onPercent(Math.min(99, Math.round(((Date.now() - startedAt) / expectedMs) * 100)));
    }, 1000);

    const out: Buffer[] = [];
    let stderr = '';
    let stalled = false;
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, audioSec * TIMEOUT_RATIO * 1000);
    let stallTimer = setTimeout(onStall, timeoutMs);
    function onStall() { stalled = true; proc.kill(); }
    function resetStall() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(onStall, timeoutMs);
    }
    const cleanup = (): void => {
      clearInterval(ticker);
      clearTimeout(stallTimer);
      if (cancelToken) cancelToken.kill = null;
    };
    proc.stdout.on('data', (d: Buffer) => { resetStall(); out.push(d); });
    proc.stderr.on('data', (d) => {
      resetStall();
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      cleanup();
      logInfo('diar', `spawn failed: ${(err as NodeJS.ErrnoException).code ?? err.name}`);
      reject(new Error('話者を分けるエンジンを起動できませんでした'));
    });
    proc.on('close', (code, signal) => {
      cleanup();
      if (cancelToken?.cancelled) {
        reject(new TranscriptionCancelledError());
        return;
      }
      if (!stalled && code === 0) {
        onPercent(100);
        resolve(Buffer.concat(out).toString('utf8'));
        return;
      }
      // ログにはユーザー名を含むパスも音声の中身も残さない
      const detail = stderr
        .split(engine.modelPath).join('<model>')
        .split(workDir).join('<tmp>')
        .split(os.homedir()).join('<home>')
        .slice(-500);
      logInfo('diar', `failed code=${code} signal=${signal} stalled=${stalled} stderr=${detail}`);
      reject(new Error(stalled ? 'エンジンが応答しませんでした' : `エンジンが異常終了しました。終了コード: ${code ?? signal}`));
    });
  });
}
