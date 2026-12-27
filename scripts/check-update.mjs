// 本物の Windows で更新を通す確認（.github/workflows/check-update.yml から使う）。GitHub の確認先へは接続しない。
//   node scripts/check-update.mjs <公開済みの旧版 ZIP> <この版の ZIP のフォルダー> <1つ上の版の ZIP のフォルダー>
// 1. 旧版（2.13.0）の導入先に、旧版が使う引数で適用する（今すぐ・終了時の両方）
// 2. この版を本体として起動し、フォルダーを確認先にして1つ上の版へ更新する（照合値の不一致・使用中・成功）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [oldZip, curDir, nextDir] = process.argv.slice(2).map((p) => path.resolve(p));
// 短い名前（RUNNER~1）のままだと、動いているプロセスの場所と突き合わせられない
const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cs-更新-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf-8'));
const cur = latest(curDir);
const next = latest(nextDir);
const unzip = (zip, dest) => {
  fs.mkdirSync(dest, { recursive: true });
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip], { cwd: dest }); // tar.exe は引数の日本語を扱えない
};
const until = async (what, ms, f) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if (await f()) return;
  throw new Error(`時間切れ: ${what}`);
};
const read = (f) => { try { return fs.readFileSync(f, 'utf-8'); } catch { return ''; } };
/** この確認で作ったフォルダーから動いているものだけを数える・止める */
const running = (dir) => execFileSync('powershell', ['-NoProfile', '-Command',
  `Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('${dir}\\') } | ForEach-Object { "$($_.Id)" }`],
{ encoding: 'utf-8' }).split(/\s+/).filter(Boolean).map(Number);
const stop = async (dir) => {
  for (const pid of running(dir)) { try { process.kill(pid); } catch { /* 既に終わった */ } }
  await sleep(1500);
};
const USER_FILES = { 'data/recordings/a.mp3': 'rec', 'memo/メモ.txt': 'memo', 'user.dll': 'dll', 'resources/whisper/my.dll': 'w' };
const putUserFiles = (dir) => {
  for (const [rel, text] of Object.entries(USER_FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
};
const verify = (dir, version) => {
  const list = JSON.parse(read(path.join(dir, 'callstack-files.json')));
  if (list.version !== version) throw new Error(`版が違います: ${list.version}`);
  for (const f of list.files) if (fs.statSync(path.join(dir, f.path)).size !== f.size) throw new Error(`大きさが違います: ${f.path}`);
  for (const [rel, text] of Object.entries(USER_FILES)) if (read(path.join(dir, rel)) !== text) throw new Error(`利用者のファイルが残っていません: ${rel}`);
  if (fs.existsSync(path.join(dir, 'callstack-update.inprogress.json'))) throw new Error('目印が残っています');
};

async function legacy(relaunch) {
  const base = path.join(root, relaunch ? '旧版-今すぐ' : '旧版-終了時');
  const installDir = path.join(base, 'CallStack');
  const stagingDir = path.join(base, '.callstack-update-staging');
  unzip(oldZip, installDir);
  unzip(path.join(curDir, cur.file), stagingDir);
  putUserFiles(installDir);
  const logFile = path.join(installDir, 'data', 'logs', 'update-apply.log');
  const args = { installDir, stagingDir, oldPid: 4194300, relaunch, logFile, version: cur.version };
  spawn(path.join(stagingDir, 'CallStack.exe'),
    [`--callstack-apply-update=${Buffer.from(JSON.stringify(args)).toString('base64url')}`],
    { detached: true, stdio: 'ignore', cwd: stagingDir }).unref();
  try {
    await until('旧版からの適用', 120_000, () => /apply (succeeded|FAILED)/.test(read(logFile)));
    if (!read(logFile).includes('apply succeeded')) throw new Error(read(logFile));
    verify(installDir, cur.version);
    if (relaunch) {
      await until('新しい版の起動', 60_000, () => read(path.join(installDir, 'data', 'logs', 'app.log')).includes(`started v${cur.version}`));
      await until('退避の片付け', 60_000, () => !fs.readdirSync(installDir).some((n) => n.startsWith('.callstack-old-')));
    } else {
      await sleep(3000);
      if (running(installDir).length > 0) throw new Error('終了時の適用なのに起動しました');
    }
  } finally {
    await stop(base);
  }
  console.log(`OK 旧版からの移行（${relaunch ? '今すぐ' : '終了時'}）`);
}

/** inspector からメインプロセスの IPC を呼ぶ */
async function call(port, expr) {
  let target;
  await until('inspector', 60_000, async () => {
    try { [target] = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { /* まだ */ }
    return !!target;
  });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const code = `globalThis.__check=(async()=>{const e=process.mainModule.require('electron');`
    + `const ipc=(c,...a)=>e.ipcMain._invokeHandlers.get(c)({sender:null},...a);return JSON.stringify(await (${expr}))})()`;
  const value = await new Promise((resolve, reject) => {
    ws.onmessage = (m) => {
      const o = JSON.parse(m.data);
      if (o.result?.result?.type === 'string') resolve(JSON.parse(o.result.result.value));
      else reject(new Error(m.data));
    };
    ws.onclose = () => reject(new Error('切れました'));
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: code, awaitPromise: true, includeCommandLineAPI: true } }));
  });
  ws.close();
  return value;
}

async function current() {
  const base = path.join(root, 'この版');
  const dir = path.join(base, 'CallStack');
  const share = path.join(root, '共有');
  fs.mkdirSync(share);
  fs.copyFileSync(path.join(nextDir, next.file), path.join(share, next.file));
  const manifest = (sha256) => fs.writeFileSync(path.join(share, 'latest.json'), JSON.stringify({ ...next, sha256 }));
  unzip(path.join(curDir, cur.file), dir);
  putUserFiles(dir);
  fs.writeFileSync(path.join(dir, 'CallStack.update.json'), JSON.stringify({ source: share, checkOnStartup: false }));
  // 「使用中」の相手。一覧にある exe を、待つだけのものに差し替えて動かす
  const busyExe = path.join(dir, 'resources', 'haas', 'haas-gguf.exe');
  fs.copyFileSync(process.execPath, busyExe);
  const log = path.join(dir, 'data', 'logs', 'update.log');
  const appLog = path.join(dir, 'data', 'logs', 'app.log');
  const install = `ipc('update:check').then(r=>r.status==='available'&&r.canInstall?ipc('update:install',0,false):r)`;
  try {
    spawn(path.join(dir, 'CallStack.exe'), ['--inspect=9455'], { detached: true, stdio: 'ignore', cwd: dir }).unref();
    await until('起動', 60_000, () => read(appLog).includes(`started v${cur.version}`));
    await sleep(3000);

    manifest('0'.repeat(64));
    const bad = await call(9455, install);
    if (bad.ok !== false || !bad.error.includes('一致しません')) throw new Error(`照合値の不一致を断りませんでした: ${JSON.stringify(bad)}`);
    console.log('OK 照合値の不一致');

    manifest(next.sha256);
    const busy = spawn(busyExe, ['-e', 'setTimeout(()=>{},120000)'], { stdio: 'ignore' });
    const r1 = await call(9455, install);
    if (r1.ok !== true) throw new Error(JSON.stringify(r1));
    await until('使用中で止まる', 120_000, () => read(log).includes('使用中です: resources/haas/haas-gguf.exe'));
    busy.kill();
    await until('元の版の起動し直し', 120_000, () => read(appLog).split(`started v${cur.version}`).length === 3);
    console.log('OK ほかのプログラムが使用中（元の版を起動し直した）');
    await stop(base);

    spawn(path.join(dir, 'CallStack.exe'), ['--inspect=9456'], { detached: true, stdio: 'ignore', cwd: dir }).unref();
    await until('起動', 60_000, () => read(appLog).split(`started v${cur.version}`).length === 4);
    await sleep(3000);
    const r2 = await call(9456, install);
    if (r2.ok !== true) throw new Error(JSON.stringify(r2));
    await until('新しい版の起動', 180_000, () => read(appLog).includes(`started v${next.version}`));
    verify(dir, next.version);
    await until('退避の片付け', 90_000, () => !fs.readdirSync(dir).some((n) => n.startsWith('.callstack-old-') || n === '.callstack-update-work'));
    console.log('OK 更新と再起動と片付け');
  } catch (err) {
    console.log(read(log));
    throw err;
  } finally {
    await stop(base);
  }
}

await legacy(true);
await legacy(false);
await current();
