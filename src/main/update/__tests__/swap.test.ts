import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applySwap, commitSwap, type SwapOptions } from '../swap.ts';
import { IN_PROGRESS_MARKER_NAME, readFileList } from '../fileList.ts';
import { cleanupAfterUpdate } from '../cleanup.ts';
import type { UpdateFs } from '../updateFs.ts';
import { EXE, NEW_FILES, OLD_FILES, USER_FILES, faultyFs, makeDist, snapshot, tempDir, write } from './helpers.ts';
import type { TestContext } from 'node:test';

const realFs = fs as unknown as UpdateFs;

async function setup(t: TestContext, useOldList = true) {
  const root = await tempDir(t);
  const installDir = path.join(root, 'CallStack');
  const newDir = path.join(root, 'new');
  await makeDist(installDir, '1.0.0', OLD_FILES);
  await makeDist(newDir, '1.1.0', NEW_FILES);
  write(installDir, USER_FILES);
  if (!useOldList) fs.rmSync(path.join(installDir, 'callstack-files.json'));
  const options: SwapOptions = {
    fs: realFs, installDir, newDir,
    oldList: useOldList ? await readFileList(realFs, installDir, EXE) : null,
    newList: await readFileList(realFs, newDir, EXE),
    exeName: EXE, from: '1.0.0', to: '1.1.0', log: () => {}, retryTotalMs: 0,
  };
  return { installDir, newDir, options, before: snapshot(installDir) };
}

const withoutBackup = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([k]) => !k.startsWith('.callstack-old-') && k !== 'callstack-update.ok'));

const cleanup = (installDir: string, appVersion: string) => cleanupAfterUpdate({
  fs: realFs, installDir, execPath: path.join(installDir, EXE), resourcesPath: path.join(installDir, 'resources'),
  appVersion, exeName: EXE, log: () => {}, sleep: async () => {},
});

test('入れ替えに成功し、利用者のファイルは残り、次の起動で退避が消える', async (t) => {
  const s = await setup(t);
  const r = await applySwap(s.options);
  assert.ok(r.ok);
  await commitSwap(s.options, r.state);
  const after = withoutBackup(snapshot(s.installDir));
  delete after['callstack-files.json'];
  assert.deepEqual(after, { ...NEW_FILES, ...USER_FILES });
  assert.ok(!fs.existsSync(path.join(s.installDir, 'resources/old-only')));
  assert.ok(!fs.existsSync(path.join(s.installDir, IN_PROGRESS_MARKER_NAME)));
  assert.equal(await cleanup(s.installDir, '1.1.0'), null);
  assert.deepEqual(fs.readdirSync(s.installDir).filter((n) => n.startsWith('.callstack') || n.startsWith('callstack-update')), []);
});

test('一覧の無いインストール先では、新しい一覧にあるものだけを入れ替える', async (t) => {
  const s = await setup(t, false);
  const r = await applySwap(s.options);
  assert.ok(r.ok);
  await commitSwap(s.options, r.state);
  assert.equal(snapshot(s.installDir)['resources/old-only/gone.dll'], 'gone');
  assert.equal(snapshot(s.installDir)['memo.txt'], 'メモ');
});

for (const useOldList of [true, false]) {
  test(`どの操作が失敗しても、元どおりか完了のどちらかになる（旧一覧${useOldList ? 'あり' : 'なし'}）`, async (t) => {
    let failures = 0;
    for (let n = 1; ; n++) {
      const s = await setup(t, useOldList);
      let count = 0;
      const r = await applySwap({ ...s.options, fs: faultyFs(() => ++count === n) });
      if (r.ok) await commitSwap(s.options, r.state);
      if (count < n) break;
      if (!r.ok) {
        failures += 1;
        assert.equal(r.restored, true, `${n} 回目`);
        assert.deepEqual(snapshot(s.installDir), s.before, `${n} 回目`);
      } else {
        assert.equal(snapshot(s.installDir)[EXE], 'exe 1.1.0', `${n} 回目`);
      }
    }
    assert.ok(failures > 8);
  });
}

test('戻せないときは目印と退避を残し、後始末でも消さない', async (t) => {
  const s = await setup(t);
  const broken = faultyFs((op, target) =>
    (op === 'copyFile' && target.endsWith(EXE)) || (op === 'rename' && target === path.join(s.installDir, 'same.txt')));
  const r = await applySwap({ ...s.options, fs: broken });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.restored, false);
  assert.ok(fs.existsSync(path.join(s.installDir, IN_PROGRESS_MARKER_NAME)));
  const backup = (!r.ok && r.backupDir)!;
  assert.ok(await cleanup(s.installDir, '1.0.0'));
  assert.equal(fs.readFileSync(path.join(backup, 'same.txt'), 'utf-8'), 'same');
  // 手で直したら、目印を消して退避も片付ける
  fs.copyFileSync(path.join(backup, 'same.txt'), path.join(s.installDir, 'same.txt'));
  assert.equal(await cleanup(s.installDir, '1.0.0'), null);
  assert.ok(!fs.existsSync(path.join(s.installDir, IN_PROGRESS_MARKER_NAME)));
});

test('目印や退避を消せなくても、入れ替えは成功・復元は成功のまま', async (t) => {
  const s = await setup(t);
  const stubborn = faultyFs((op, target) => (op === 'unlink' || op === 'rmdir')
    && (target.endsWith(IN_PROGRESS_MARKER_NAME) || target.includes('.callstack-old-')));
  const r = await applySwap({ ...s.options, fs: stubborn });
  assert.ok(r.ok);
  await commitSwap({ ...s.options, fs: stubborn }, r.state);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.installDir, IN_PROGRESS_MARKER_NAME), 'utf-8')).state, 'done');
  assert.equal(await cleanup(s.installDir, '1.1.0'), null);

  const f = await setup(t);
  const fail = faultyFs((op, target) => (op === 'copyFile' && target.endsWith(EXE))
    || ((op === 'unlink' || op === 'rmdir') && target.includes('.callstack-old-'))
    || (op === 'unlink' && target.endsWith(IN_PROGRESS_MARKER_NAME)));
  const back = await applySwap({ ...f.options, fs: fail });
  assert.equal(!back.ok && back.restored, true);
  assert.equal(await cleanup(f.installDir, '1.0.0'), null);
  assert.deepEqual(snapshot(f.installDir), f.before);
});

test('同じ名前のフォルダーがある・data を含む・目印があるときは何もしない', async (t) => {
  const s = await setup(t);
  fs.mkdirSync(path.join(s.installDir, 'locales/new.pak'), { recursive: true });
  assert.equal((await applySwap(s.options)).ok, false);
  const d = await setup(t);
  const withData = { ...d.options.newList, files: [...d.options.newList.files, { path: 'data/data.json', size: 1, sha256: 'a'.repeat(64) }] };
  assert.equal((await applySwap({ ...d.options, newList: withData })).ok, false);
  assert.deepEqual(snapshot(d.installDir), d.before);
  write(d.installDir, { [IN_PROGRESS_MARKER_NAME]: '{}' });
  assert.equal((await applySwap(d.options)).ok, false);
});
