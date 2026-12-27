import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createApplierV2, createLegacyApplier, type ApplierDeps } from '../applier.ts';
import { acquireLock, probeSwapLock } from '../lock.ts';
import { startHandoff } from '../handoff.ts';
import { makePipePath, type ApplyV2Args } from '../protocol.ts';
import type { UpdateFs } from '../updateFs.ts';
import { EXE, NEW_FILES, OLD_FILES, USER_FILES, faultyFs, makeDist, once, snapshot, tempDir, write } from './helpers.ts';

const realFs = fs as unknown as UpdateFs;
const OLD_PID = 4242;

const connect = (pipe: string): Promise<net.Socket> => new Promise((resolve, reject) => {
  const socket = net.connect(pipe);
  socket.once('error', reject);
  socket.once('connect', () => resolve(socket));
});

async function setup(t: TestContext) {
  const root = await tempDir(t);
  const installDir = path.join(root, 'CallStack');
  const workDir = path.join(installDir, '.callstack-update-work');
  const stagingDir = path.join(workDir, 'new');
  await makeDist(installDir, '1.0.0', OLD_FILES);
  write(installDir, USER_FILES);
  await makeDist(stagingDir, '1.1.0', NEW_FILES);
  const state = { alive: true, spawned: [] as string[][], notified: [] as string[], log: [] as string[] };
  const deps: ApplierDeps = {
    fs: realFs, appVersion: '1.1.0', exeName: EXE,
    log: (m) => state.log.push(m),
    notifyFailure: async (m) => { state.notified.push(m); },
    onLaunched: () => {},
    spawnApp: async (_exe, args) => { state.spawned.push(args); },
    isPidAlive: () => state.alive,
    acquireLock, connect,
    sleep: () => new Promise((r) => setTimeout(r, 1)),
    goTimeoutMs: 2000, goneGraceMs: 20, exitTimeoutMs: 500, busyTimeoutMs: 1000, retryTotalMs: 0,
  };
  const args = (pipe: string): ApplyV2Args => ({
    protocol: 2, installDir, workDir, stagingDir, oldPid: OLD_PID, from: '1.0.0', version: '1.1.0', pipe,
    logFile: path.join(root, 'update.log'),
  });
  const exe = (): string => fs.readFileSync(path.join(installDir, EXE), 'utf-8');
  return { root, installDir, workDir, stagingDir, state, deps, args, exe };
}

/** 本体の役。適用する役を同じプロセスで動かす。 */
async function handshake(s: Awaited<ReturnType<typeof setup>>, deps: ApplierDeps = s.deps) {
  const pipe = makePipePath();
  let result!: Promise<number>;
  const child = Object.assign(new EventEmitter(), { kill: () => {} });
  const handoff = startHandoff({
    pipePath: pipe,
    spawn: () => {
      result = createApplierV2(s.args(pipe), deps).run();
      return child;
    },
    readyTimeoutMs: 5000, goingTimeoutMs: 2000,
  });
  return { handoff, result: () => result };
}

test('合図をして入れ替え、新しい版を1回だけ起動する', async (t) => {
  const s = await setup(t);
  const h = await handshake(s);
  const handoff = await h.handoff;
  assert.equal(s.exe(), 'exe 1.0.0');
  await handoff.go();
  s.state.alive = false;
  assert.equal(await h.result(), 0);
  assert.equal(s.exe(), 'exe 1.1.0');
  assert.deepEqual(s.state.spawned, [['--updated-from=1.0.0']]);
  assert.equal(s.state.notified.length, 0);
  assert.equal(await probeSwapLock(s.installDir), false);
});

test('本体が終わらないと入れ替えず、起動もしない', async (t) => {
  const s = await setup(t);
  const h = await handshake(s);
  await (await h.handoff).go();
  assert.equal(await h.result(), 1);
  assert.equal(s.exe(), 'exe 1.0.0');
  assert.deepEqual(s.state.spawned, []);
  assert.equal(s.state.notified.length, 1);
});

test('go の前に切れたら何も変えない（本体が居れば起動せず、居なければ旧版を1回起動する）', async (t) => {
  for (const alive of [true, false]) {
    const s = await setup(t);
    const h = await handshake(s);
    const handoff = await h.handoff;
    s.state.alive = alive;
    handoff.abort();
    assert.equal(await h.result(), 1);
    assert.equal(s.exe(), 'exe 1.0.0');
    assert.deepEqual(s.state.spawned, alive ? [] : [['--update-failed']]);
  }
});

test('錠が取れないと入れ替えない。起動した側は入れ替え中とわかる', async (t) => {
  const s = await setup(t);
  let launched = 0;
  const held = await acquireLock(s.installDir, () => { launched += 1; });
  assert.ok(held);
  try {
    assert.equal(await probeSwapLock(s.installDir), true);
    const h = await handshake(s);
    await assert.rejects(h.handoff, /ほかの更新が進行中/);
    assert.equal(await h.result(), 1);
    assert.equal(s.exe(), 'exe 1.0.0');
    assert.deepEqual(s.state.spawned, []);
  } finally {
    await held.release();
  }
  assert.equal(launched, 1);
});

test('確認で断るときは ready を返さない', async (t) => {
  const s = await setup(t);
  write(s.installDir, { 'callstack-update.inprogress.json': '{}' });
  const h = await handshake(s);
  await assert.rejects(h.handoff, /目印/);
  await h.result();
  assert.equal(s.exe(), 'exe 1.0.0');
  assert.deepEqual(s.state.spawned, []);
});

/** 本体が終わった後の失敗。どれも旧版を1回だけ起動する。 */
const failures: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => ApplierDeps]> = [
  ['準備の失敗', (s) => ({ ...s.deps, fs: faultyFs((op, target) => op === 'copyFile' && target.endsWith(EXE)) })],
  ['差し替えの失敗', (s) => ({ ...s.deps, fs: faultyFs(once((op, target) => op === 'rename' && target === path.join(s.installDir, EXE))) })],
  ['使用中', (s) => ({ ...s.deps, fs: faultyFs((op, target) => op === 'open' && target.endsWith('same.txt'), 'EBUSY') })],
  ['新しい版を起動できない', (s) => ({
    ...s.deps,
    spawnApp: async (_e, args) => {
      if (args[0]?.startsWith('--updated-from')) throw new Error('spawn');
      s.state.spawned.push(args);
    },
  })],
  ['小窓の失敗', (s) => ({
    ...s.deps,
    fs: faultyFs((op, target) => op === 'copyFile' && target.endsWith(EXE)),
    notifyFailure: async () => { throw new Error('dialog'); },
  })],
  ['想定外の例外', (s) => ({ ...s.deps, sleep: undefined, isPidAlive: (() => {
    let calls = 0;
    return () => {
      if (s.state.alive) return true;
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return false;
    };
  })() })],
];

for (const [name, make] of failures) {
  test(`${name}: 元に戻して旧版を1回だけ起動する`, async (t) => {
    const s = await setup(t);
    const before = snapshot(s.installDir);
    const h = await handshake(s, make(s));
    await (await h.handoff).go();
    s.state.alive = false;
    assert.equal(await h.result(), 1);
    assert.deepEqual(s.state.spawned, [['--update-failed']]);
    assert.deepEqual(snapshot(s.installDir), before);
    assert.equal(await probeSwapLock(s.installDir), false);
  });
}

async function legacy(t: TestContext, relaunch: boolean) {
  const s = await setup(t);
  // 旧版は、インストール先の隣に展開し、一覧の無いインストール先へ適用する
  const staging = path.join(s.root, '.callstack-update-staging');
  fs.renameSync(s.stagingDir, staging);
  fs.rmSync(s.workDir, { recursive: true });
  fs.rmSync(path.join(s.installDir, 'callstack-files.json'));
  s.state.alive = false;
  const args = {
    installDir: s.installDir, stagingDir: staging, oldPid: OLD_PID, relaunch, logFile: 'x', version: '1.1.0',
  };
  return { ...s, args };
}

test('旧版の引数: 一覧が無くても入れ替え、利用者のファイルは残る', async (t) => {
  for (const relaunch of [true, false]) {
    const s = await legacy(t, relaunch);
    assert.equal(await createLegacyApplier(s.args, s.deps).run(), 0);
    assert.equal(s.exe(), 'exe 1.1.0');
    const after = snapshot(s.installDir);
    for (const [k, v] of Object.entries(USER_FILES)) assert.equal(after[k], v, k);
    assert.deepEqual(s.state.spawned, relaunch ? [['--updated-from=']] : []);
  }
});

test('旧版の引数: 失敗したら、relaunch のときだけ旧版を起動して知らせる', async (t) => {
  for (const relaunch of [true, false]) {
    const s = await legacy(t, relaunch);
    const deps = { ...s.deps, fs: faultyFs((op, target) => op === 'copyFile' && target.endsWith(EXE)) };
    assert.equal(await createLegacyApplier(s.args, deps).run(), 1);
    assert.equal(s.exe(), 'exe 1.0.0');
    assert.deepEqual(s.state.spawned, relaunch ? [[]] : []);
    assert.equal(s.state.notified.length, relaunch ? 1 : 0);
  }
});

test('旧版の引数: 済んだ目印・そろっている途中の目印は消して進め、そろっていなければ止める', async (t) => {
  for (const marker of ['{"state":"restored"}', '{"state":"done"}']) {
    const s = await legacy(t, true);
    write(s.installDir, { 'callstack-update.inprogress.json': marker });
    assert.equal(await createLegacyApplier(s.args, s.deps).run(), 0);
    assert.equal(s.exe(), 'exe 1.1.0');
  }
  const whole = await legacy(t, true);
  // 1.0.0 の一覧がそろっている状態（利用者のファイルは一覧に入れない）
  const clean = path.join(whole.root, 'clean');
  await makeDist(clean, '1.0.0', OLD_FILES);
  fs.copyFileSync(path.join(clean, 'callstack-files.json'), path.join(whole.installDir, 'callstack-files.json'));
  write(whole.installDir, { 'callstack-update.inprogress.json': '{"from":"","to":"1.0.0"}' });
  assert.equal(await createLegacyApplier(whole.args, whole.deps).run(), 0);
  assert.equal(whole.exe(), 'exe 1.1.0');

  const broken = await legacy(t, true);
  write(broken.installDir, { 'callstack-update.inprogress.json': '{"from":"1.0.0","to":"1.1.0"}' });
  assert.equal(await createLegacyApplier(broken.args, broken.deps).run(), 1);
  assert.equal(broken.exe(), 'exe 1.0.0');
});

test('旧版の引数: 一覧が無くても、目印の退避に戻すものが無ければ進め、残っていれば止める', async (t) => {
  const name = '.callstack-old-20260101T000000-0123abcd';
  const cases: Array<[(dir: string) => string, Record<string, string>, boolean]> = [
    [(d) => path.join(d, name), {}, true], // 退避フォルダーが無い
    [(d) => path.join(d, name), { [`${name}/更新が途中で止まったときは.txt`]: 'x' }, true],
    [(d) => path.join(d, name), { [`${name}/same.txt`]: 'same' }, false],
    [(d) => path.join(d, '.callstack-old-手作り'), {}, false], // この方式の名前でない
    [(d) => path.join(d, 'sub', name), {}, false], // 直下でない
  ];
  for (const [backupDir, files, ok] of cases) {
    const s = await legacy(t, true);
    write(s.installDir, files);
    write(s.installDir, {
      'callstack-update.inprogress.json': JSON.stringify({ from: '', to: '1.1.0', backupDir: backupDir(s.installDir) }),
    });
    assert.equal(await createLegacyApplier(s.args, s.deps).run(), ok ? 0 : 1);
    assert.equal(s.exe(), ok ? 'exe 1.1.0' : 'exe 1.0.0');
  }
});
