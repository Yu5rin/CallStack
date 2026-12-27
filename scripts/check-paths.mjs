// 日本語を含むフォルダで、Vosk のライブ認識と whisper-cli が動くことを確かめる（Windows 専用）。
// 使い方: node --experimental-strip-types scripts/check-paths.mjs
// 事前に npm ci が必要。ダウンロードするだけで、何も公開しない。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav16kMono } from '../src/main/haasUtil.ts';
import { buildWhisperRun } from '../src/main/whisperArgs.ts';

const SELF = fileURLToPath(import.meta.url);
const DATA = 'C:\\追加\\CallStack\\data';
// アプリと同じ配布元（src/main/vosk.ts・whisperBinary.ts・whisperModels.ts）
const VOSK_ENGINE_URL = 'https://github.com/alphacep/vosk-api/releases/download/v0.3.42/vosk-win64-0.3.42.zip';
const VOSK_MODEL_URL = 'https://alphacephei.com/vosk/models/vosk-model-small-ja-0.22.zip';
const WHISPER_MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin';
// b4938 と、以前にダウンロードした利用者の手元にある v1.9.1 の両方を確かめる
const WHISPER_TAGS = ['b4938', 'v1.9.1'];
const PROMPT = '見積書、納期、請求書';

const fail = (message) => { console.error(`NG: ${message}`); process.exit(1); };

function findFile(dir, name) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const found = findFile(p, name);
      if (found) return found;
    } else if (e.name.toLowerCase() === name) return p;
  }
  return null;
}

/** 1 秒のトーン（16kHz mono） */
const tone = () => Int16Array.from({ length: 16000 }, (_, i) => Math.round(3000 * Math.sin(i / 6)));

// ---- 子プロセス: 旧方式（絶対パスをそのまま渡す）。落ちても親に影響しない ----
async function voskOldWay(dll, modelDir) {
  const koffi = createRequire(import.meta.url)('koffi');
  koffi.config({ sync_stack_size: 16 * 1024 * 1024, sync_heap_size: 8 * 1024 * 1024 });
  process.env.Path = `${path.dirname(dll)};${process.env.Path ?? ''}`;
  const modelNew = koffi.load(dll).func('void* vosk_model_new(const char*)');
  console.log(modelNew(modelDir) ? '旧方式: 読み込めた' : '旧方式: 読み込めなかった');
}

// ---- 子プロセス: 本物の voskWorker.cjs を、process.parentPort の代わりを用意して動かす ----
async function voskWorker(dll, modelDir) {
  let receive = null;
  const sent = [];
  process.parentPort = {
    on: (_event, handler) => { receive = handler; },
    postMessage: (msg) => { sent.push(msg); },
  };
  createRequire(import.meta.url)('../electron/voskWorker.cjs');
  const post = (data) => receive({ data });
  const expect = (type) => {
    if (!sent.some((m) => m.type === type)) fail(`'${type}' が返らない: ${JSON.stringify(sent)}`);
  };
  const cwd = process.cwd();
  post({ type: 'start', dllPath: dll, modelDir });
  expect('started');
  if (process.cwd() !== cwd) fail('作業フォルダが戻っていない');
  post({ type: 'pcm', data: new Uint8Array(tone().buffer) });
  post({ type: 'stop' });
  expect('stopped');
  if (sent.some((m) => m.type === 'error')) fail(JSON.stringify(sent));
  post({ type: 'unload' });
  expect('unloaded');
  console.log('OK: voskWorker.cjs でモデルの読み込みと認識ができた');
}

// ---- 親 ----
function run(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf-8', timeout: 180_000, windowsHide: true, ...options });
  if (r.stdout) console.log(r.stdout.trimEnd());
  if (r.stderr) console.log(r.stderr.trimEnd());
  if (r.error) console.log(`起動の失敗: ${r.error.message}`);
  console.log(`終了コード: ${r.status}`);
  return r;
}

function download(url, file) {
  mkdirSync(path.dirname(file), { recursive: true });
  // curl・tar は日本語の引数を受け取れないことがあるので、保存先は作業フォルダで指定する
  const r = run(
    'curl.exe',
    ['--fail', '--location', '--silent', '--show-error', '--retry', '3', '--output', path.basename(file), url],
    { cwd: path.dirname(file) },
  );
  if (r.status !== 0) fail(`ダウンロードに失敗: ${url}`);
}

function downloadZip(url, dir) {
  const zip = path.join(process.env.RUNNER_TEMP ?? process.env.TEMP, 'check-paths.zip');
  download(url, zip);
  mkdirSync(dir, { recursive: true });
  // Windows 同梱の tar は zip を展開できる（Git の tar は使えないので場所を指定する）
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  if (run(tar, ['-xf', zip], { cwd: dir }).status !== 0) fail(`展開に失敗: ${url}`);
  rmSync(zip);
}

function checkVosk() {
  const engineDir = path.join(DATA, 'vosk');
  const modelDir = path.join(DATA, 'vosk-models', 'small-ja');
  downloadZip(VOSK_ENGINE_URL, engineDir);
  downloadZip(VOSK_MODEL_URL, modelDir);
  const dll = findFile(engineDir, 'libvosk.dll') ?? fail('libvosk.dll がない');
  const root = path.join(modelDir, 'vosk-model-small-ja-0.22');
  const node = (mode) => run(process.execPath, ['--experimental-strip-types', SELF, mode, dll, root]);

  console.log('--- Vosk 旧方式（結果を表示するだけ） ---');
  node('--vosk-old');
  console.log('--- Vosk 新方式 ---');
  if (node('--vosk-worker').status !== 0) fail('Vosk の新方式が失敗した');
}

function checkWhisper() {
  const model = path.join(DATA, 'models', 'ggml-tiny.bin');
  download(WHISPER_MODEL_URL, model);
  const workDir = path.join(DATA, 'whisper-work');
  mkdirSync(workDir, { recursive: true });

  for (const tag of WHISPER_TAGS) {
    const binDir = path.join(DATA, `whisper-${tag}`);
    downloadZip(`https://github.com/ggml-org/whisper.cpp/releases/download/${tag}/whisper-blas-bin-x64.zip`, binDir);
    const exe = findFile(binDir, 'whisper-cli.exe') ?? fail('whisper-cli.exe がない');
    const outBase = path.join(workDir, `tts-${tag}`);
    const wav = `${outBase}.wav`;
    writeFileSync(wav, encodeWav16kMono(tone()));
    const options = { workDir, model, wav, outBase, language: 'ja', threads: 4, prompt: PROMPT };

    console.log(`--- whisper ${tag} 旧方式（結果を表示するだけ） ---`);
    run(exe, ['-m', model, '-f', wav, '-of', outBase, '-oj', '-l', 'ja', '-t', '4', '-pp', '--prompt', PROMPT]);
    console.log(`旧方式の JSON 出力: ${existsSync(`${outBase}.json`) ? 'あり' : 'なし'}`);
    rmSync(`${outBase}.json`, { force: true });

    console.log(`--- whisper ${tag} 新方式 ---`);
    const app = buildWhisperRun(options);
    writeFileSync(app.argsFile, app.argsContent, 'utf-8');
    if (run(exe, app.args, { cwd: app.cwd }).status !== 0) fail(`whisper ${tag} が失敗した`);
    // whisper-cli は音声を読めなくても 0 で終わるので、出力の有無で確かめる
    if (!existsSync(`${outBase}.json`)) fail(`whisper ${tag} の JSON が出力されていない`);
    JSON.parse(readFileSync(`${outBase}.json`, 'utf-8'));

    // 用語ヒントが化けずに届くことを確かめる。知らない引数を足すと、
    // whisper-cli は受け取った --prompt の値を含む使い方を表示して終わる
    console.log(`--- whisper ${tag} 用語ヒントの受け渡し ---`);
    writeFileSync(app.argsFile, `${app.argsContent}--check-prompt\n`, 'utf-8');
    const usage = run(exe, app.args, { cwd: app.cwd });
    if (!`${usage.stdout}${usage.stderr}`.includes(PROMPT)) fail(`whisper ${tag} に用語ヒントが正しく届いていない`);
    console.log(`OK: whisper ${tag}`);
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === '--vosk-old') await voskOldWay(...rest);
else if (mode === '--vosk-worker') await voskWorker(...rest);
else {
  if (process.platform !== 'win32') fail('Windows で実行してください');
  checkVosk();
  checkWhisper();
  console.log('OK: すべて確認できた');
}
