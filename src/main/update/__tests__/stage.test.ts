import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { copyWithStall, stagePackage } from '../stage.ts';
import { cannotInstallReason, type InstallEnv } from '../installable.ts';
import { sha256File, type UpdateFs } from '../updateFs.ts';
import { EXE, NEW_FILES, OLD_FILES, makeDist, snapshot, tempDir, write } from './helpers.ts';

const realFs = fs as unknown as UpdateFs;

/** 展開の代わりに、用意したフォルダーを写す（zip の展開は zipExtract のテストで確かめる）。 */
async function setup(t: TestContext, prefix = '') {
  const root = await tempDir(t);
  const dist = path.join(root, 'dist');
  await makeDist(dist, '1.1.0', NEW_FILES);
  const zip = path.join(root, 'a.zip');
  fs.writeFileSync(zip, 'zip');
  const options = {
    fs: realFs, zipPath: zip, newDir: path.join(root, 'new'), sha256: await sha256File(realFs, zip),
    version: '1.1.0', exeName: EXE,
    extract: async (_z: string, dest: string) => { fs.cpSync(dist, path.join(dest, prefix), { recursive: true }); },
  };
  return { root, dist, zip, options };
}

test('照合・展開・一覧との突き合わせ（1段包まれていれば引き上げる）', async (t) => {
  for (const prefix of ['', 'CallStack']) {
    const s = await setup(t, prefix);
    assert.equal((await stagePackage(s.options)).version, '1.1.0');
    assert.equal(snapshot(s.options.newDir)[EXE], 'exe 1.1.0');
    assert.equal(fs.existsSync(s.zip), false);
  }
});

test('照合値・版・中身・余分なファイルが合わなければ中止し、ZIP を消す', async (t) => {
  const cases: Array<(s: Awaited<ReturnType<typeof setup>>) => void> = [
    (s) => { s.options.sha256 = '0'.repeat(64); },
    (s) => { s.options.sha256 = null as unknown as string; },
    (s) => { s.options.version = '1.2.0'; },
    (s) => write(s.dist, { 'same.txt': 'SAME' }),
    (s) => write(s.dist, { 'extra.dll': 'x' }),
    (s) => fs.rmSync(path.join(s.dist, 'callstack-files.json')),
  ];
  for (const change of cases) {
    const s = await setup(t);
    change(s);
    await assert.rejects(stagePackage(s.options));
    assert.equal(fs.existsSync(s.zip), false);
  }
});

test('フォルダーからの写しは、大きすぎれば中止する', async (t) => {
  const s = await setup(t);
  const dest = path.join(s.root, 'copy.zip');
  await copyWithStall(realFs, s.zip, dest, { onProgress: () => {} });
  assert.equal(fs.readFileSync(dest, 'utf-8'), 'zip');
  await assert.rejects(copyWithStall(realFs, s.zip, dest, { onProgress: () => {}, maxBytes: 1 }));
});

test('入れ替えられない理由', async (t) => {
  const root = await tempDir(t);
  await makeDist(root, '1.0.0', OLD_FILES);
  const env: InstallEnv = {
    fs: realFs, isPackaged: true, platform: 'win32', e2e: false, installDir: root,
    portableDir: null, appVersion: '1.0.0', exeName: EXE,
  };
  assert.equal(await cannotInstallReason(env), null);
  assert.ok(await cannotInstallReason({ ...env, isPackaged: false }));
  assert.ok(await cannotInstallReason({ ...env, platform: 'linux' }));
  assert.equal(await cannotInstallReason({ ...env, platform: 'linux', e2e: true }), null);
  assert.ok(await cannotInstallReason({ ...env, portableDir: 'x' }));
  assert.ok(await cannotInstallReason({ ...env, appVersion: '1.0.1' }));
  write(root, { 'Uninstall CallStack.exe': '' });
  assert.match((await cannotInstallReason(env))!, /インストーラー版/);
  fs.rmSync(path.join(root, 'Uninstall CallStack.exe'));
  write(root, { 'callstack-update.inprogress.json': '{}' });
  assert.match((await cannotInstallReason(env))!, /目印/);
  fs.rmSync(path.join(root, 'callstack-files.json'));
  assert.ok(await cannotInstallReason(env));
});
