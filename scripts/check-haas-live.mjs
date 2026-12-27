// haas-gguf のライブ認識（--live-stdin）のやり取りを確かめる。
// 使い方: node --experimental-strip-types scripts/check-haas-live.mjs <haas-gguf> <モデル.gguf>
// 確かめること: READY が出る / 1回送るごとにタブ入りの行が1つ返る / 終了の合図のあと
// タブなしの行が1つ出る / 終了コード 0。
import { spawn } from 'node:child_process';
import os from 'node:os';
import { encodeLiveFrame, liveThreadCount } from '../src/main/haasLiveLogic.ts';

const FRAMES = 5;
const [exe, model] = process.argv.slice(2);
let child = null;

function fail(message) {
  console.error(`NG: ${message}`);
  child?.kill();
  process.exit(1);
}

if (!exe || !model) fail('引数に haas-gguf とモデルのパスを指定してください');
setTimeout(() => fail('60 秒以内に終わりませんでした'), 60_000).unref();

// Windows の標準入力がテキストモードのままだと壊れるバイト列
// （0x1A はファイルの終わり扱い、0x0D 0x0A は改行に変換される）。
// 16bit の音声からは 0x0D 0x0A の並びを作れないので、float の値を直接書き込む（約 0.016 の小さな値）。
const PROBES = [Buffer.from([0x1a, 0x1a, 0x80, 0x3c]), Buffer.from([0x0d, 0x0a, 0x80, 0x3c])];

/** 1秒ぶんの音（偶数番目はトーン、奇数番目は雑音） */
function makeFrame(index) {
  const samples = Int16Array.from({ length: 16000 }, (_, i) => (index % 2 === 0
    ? Math.round(3000 * Math.sin(i / 6))
    : Math.round((Math.random() - 0.5) * 2000)));
  const frame = encodeLiveFrame(samples);
  PROBES.forEach((bytes, i) => bytes.copy(frame, 4 + (100 + i) * 4));
  if (!frame.includes(0x1a) || !frame.includes(Buffer.from([0x0d, 0x0a]))) fail('確認用のバイト列が入っていません');
  return frame;
}

const lines = [];
let wake = () => {};
let exit = null;
let rest = '';
let stderr = '';

const startedAt = performance.now();
child = spawn(
  exe,
  ['-m', model, '--live-stdin', '--method', 'draft', '--backend', 'cpu', '-t', String(liveThreadCount(os.cpus().length))],
  { windowsHide: true },
);
child.on('error', (err) => fail(`起動できません: ${err.message}`));
child.stdin.on('error', () => {});   // 先に終了した場合は close で扱う
child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  const parts = (rest + d).split('\n');
  rest = parts.pop();
  lines.push(...parts.map((l) => l.replace(/\r$/, '')));
  wake();
});
const closed = new Promise((resolve) => child.on('close', (code, signal) => {
  exit = { code, signal };
  resolve();
  wake();
}));

/** lines が count 行になるまで待つ */
async function waitLines(count) {
  while (lines.length < count) {
    if (exit) fail(`途中で終了しました code=${exit.code} signal=${exit.signal}\n${stderr}`);
    await new Promise((resolve) => { wake = resolve; });
  }
}

await waitLines(1);
if (lines[0] !== 'READY') fail(`READY ではありません: ${JSON.stringify(lines[0])}`);
console.log(`READY ${Math.round(performance.now() - startedAt)}ms`);

for (let i = 0; i < FRAMES; i++) {
  const sentAt = performance.now();
  child.stdin.write(makeFrame(i));
  await waitLines(i + 2);
  console.log(`frame ${i + 1}: ${Math.round(performance.now() - sentAt)}ms ${JSON.stringify(lines[i + 1])}`);
  if (lines.length !== i + 2) fail('1回の送信に複数の行が返りました');
  if (!lines[i + 1].includes('\t')) fail('返事の行にタブがありません');
}

child.stdin.end(Buffer.alloc(4));   // サンプル数 0 = 終了
await closed;
if (rest) lines.push(rest.replace(/\r$/, ''));
const tail = lines.slice(FRAMES + 1);
console.log(`final: ${JSON.stringify(tail)} exit=${exit.code}`);
if (exit.code !== 0) fail(`終了コードが 0 ではありません: ${exit.code} signal=${exit.signal}\n${stderr}`);
if (tail.length !== 1 || tail[0].includes('\t')) fail('最後の行はタブなしの1行である必要があります');
console.log('OK');
