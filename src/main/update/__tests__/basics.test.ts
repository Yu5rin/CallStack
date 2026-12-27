import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compareVersions, parseVersion } from '../version.ts';
import { assetFileName, DEFAULT_SOURCE, parseSource } from '../source.ts';
import { forGitHub, forManifest, latestFromAtom, parseChecksum } from '../feed.ts';
import { loadPolicy, parsePolicy } from '../policy.ts';
import { checkLatest, type CheckDeps } from '../check.ts';
import { gateReason } from '../gate.ts';
import { parseFileList } from '../fileList.ts';
import { analyzeApplyLog, encodeApplyArg, encodeApplyV2, parseApplyArg, parseApplyV2, parseUpdatedFrom } from '../protocol.ts';
import { mergeSettings } from '../../../shared/mergeSettings.ts';
import { writeReleaseFiles } from '../../../../scripts/write-release-files.mjs';
import { writeFileList } from '../../../../scripts/write-file-list.mjs';
import { EXE, tempDir, write } from './helpers.ts';

const SHA = 'a'.repeat(64);

test('版の読み取りと比較', () => {
  assert.deepEqual(parseVersion(' v1.2.3 '), [1, 2, 3]);
  assert.deepEqual(parseVersion('1.2.3.0'), [1, 2, 3]);
  assert.deepEqual(parseVersion('2.0'), [2, 0, 0]);
  assert.equal(parseVersion('1.2.3-beta'), null);
  assert.equal(parseVersion(''), null);
  assert.ok(compareVersions([1, 10, 0], [1, 9, 0]) > 0);
});

test('確認先の指定', () => {
  assert.equal(parseSource('  '), DEFAULT_SOURCE);
  assert.deepEqual(parseSource('https://github.com/a/b/releases'), { kind: 'github', location: 'https://github.com/a/b' });
  assert.equal(parseSource('https://example.test/up/').location, 'https://example.test/up/latest.json');
  assert.equal(parseSource('https://example.test/x.json').kind, 'manifest');
  assert.equal(parseSource('\\\\server\\tools', 'win32').kind, 'folder');
  assert.equal(parseSource('D:\\up', 'win32').kind, 'folder');
  for (const bad of ['http://example.test/', 'file:///c:/x', '..\\up', 'up', '/tmp/x']) {
    assert.throws(() => parseSource(bad, 'win32'), bad);
  }
});

const atom = (tags: string[]): string => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
${tags.map((t) => `<entry><link rel="alternate" type="text/html" href="https://github.com/a/b/releases/tag/${t}"/></entry>`).join('\n')}
</feed>`;

test('Atom は並び順に頼らず最大の正式版を選ぶ', () => {
  assert.equal(latestFromAtom(atom(['v1.9.0', 'v1.10.0', 'v2.0.0-beta', 'v1.2.0']))?.tag, 'v1.10.0');
  assert.equal(latestFromAtom(atom(['v2.0.0-beta'])), null);
  assert.equal(latestFromAtom(atom([])), null);
});

test('Atom でない応答は失敗にする', () => {
  for (const bad of [
    '<html><body>社内の認証</body></html>',
    atom(['v9.0.0']).slice(0, -10),
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/1999/xhtml"></feed>',
    '',
  ]) assert.throws(() => latestFromAtom(bad));
});

test('照合値の読み取り', () => {
  const name = assetFileName('1.1.0');
  assert.equal(parseChecksum(`\uFEFF${SHA.toUpperCase()}  *${name}\r\n`, name), SHA);
  assert.equal(parseChecksum(SHA, name), SHA);
  assert.equal(parseChecksum(`${SHA}  other.zip\n`, name), null);
  assert.equal(parseChecksum('<html>', name), null);
});

test('latest.json', () => {
  const folder = { kind: 'folder' as const, location: '\\\\s\\t' };
  const r = forManifest(folder, `{"version":"1.1.0","sha256":"${SHA}","notes":"a"}`);
  assert.equal(r.downloadUrl, '\\\\s\\t\\CallStack-1.1.0-win-x64.zip');
  const web = forManifest(parseSource('https://example.test/u/'), `{"version":"1.1.0","file":"a.zip","sha256":"${SHA}"}`);
  assert.equal(web.downloadUrl, 'https://example.test/u/a.zip');
  for (const bad of [
    '<html>', '[]', `{"version":"x","sha256":"${SHA}"}`, '{"version":"1.1.0"}',
    `{"version":"1.1.0","sha256":"${SHA}","file":"../a.zip"}`,
    `{"version":"1.1.0","sha256":"${SHA}","file":"https://evil.test/a.zip"}`,
  ]) assert.throws(() => forManifest(folder, bad), bad);
});

test('旧版の添付の選び方では、添付が増えても ZIP が選ばれる', () => {
  const names = ['latest.json', `${assetFileName('1.1.0')}.sha256`, assetFileName('1.1.0')];
  assert.deepEqual(names.filter((n) => /-win-x64\.zip$/i.test(n)), [assetFileName('1.1.0')]);
  assert.match(forGitHub(DEFAULT_SOURCE, 'v1.1.0', [1, 1, 0]).downloadUrl, /\/releases\/download\/v1\.1\.0\/CallStack-1\.1\.0-win-x64\.zip$/);
});

test('管理者の設定', async (t) => {
  assert.deepEqual(parsePolicy('\uFEFF{ // 共有\n "source": "\\\\\\\\s\\\\t", /* x */ "disabled": false, }'), {
    source: '\\\\s\\t', checkOnStartup: null, disabled: false, broken: false,
  });
  assert.equal(parsePolicy('{').disabled, true);
  assert.equal(parsePolicy('[]').broken, true);
  const dir = await tempDir(t);
  assert.equal(loadPolicy(dir), null);
});

test('確認の結果', async () => {
  const deps = (pages: Record<string, { status: number; body: string }>): CheckDeps => ({
    get: async (url) => pages[url] ?? { status: 404, body: '' },
    readText: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    log: () => {},
  });
  const feed = `${DEFAULT_SOURCE.location}/releases.atom`;
  const sha = `${DEFAULT_SOURCE.location}/releases/download/v1.1.0/CallStack-1.1.0-win-x64.zip.sha256`;
  const ok = { status: 200, body: atom(['v1.1.0']) };
  assert.equal((await checkLatest(DEFAULT_SOURCE, '1.1.0', deps({ [feed]: ok }))).status, 'upToDate');
  assert.equal((await checkLatest(DEFAULT_SOURCE, '1.0.0', deps({ [feed]: ok }))).status, 'preparing');
  assert.equal((await checkLatest(DEFAULT_SOURCE, '1.0.0', deps({ [feed]: ok, [sha]: { status: 200, body: '<html>' } }))).status, 'preparing');
  const found = await checkLatest(DEFAULT_SOURCE, '1.0.0', deps({ [feed]: ok, [sha]: { status: 200, body: SHA } }));
  assert.equal(found.status === 'available' && found.release.sha256, SHA);
  assert.equal((await checkLatest(DEFAULT_SOURCE, '1.0.0', deps({ [feed]: { status: 200, body: '<html></html>' } }))).status, 'error');
  assert.equal((await checkLatest({ kind: 'folder', location: '/no' }, '1.0.0', deps({}))).status, 'error');
  const slow: CheckDeps = { ...deps({}), get: () => new Promise(() => {}), timeoutMs: 30 };
  assert.equal((await checkLatest(DEFAULT_SOURCE, '1.0.0', slow)).status, 'error');
});

test('古い設定ファイルを読んでも落ちず、廃止した項目は引き継がない', () => {
  const old = { checkUpdatesOnStartup: false, autoUpdateEnabled: true, autoInstallUpdates: true };
  const merged = mergeSettings(old as never) as unknown as Record<string, unknown>;
  assert.equal(merged.checkUpdatesOnStartup, false);
  assert.equal(merged.updateSource, '');
  assert.ok(!('autoInstallUpdates' in merged) && !('autoUpdateEnabled' in merged));
});

test('始められない条件', () => {
  const idle = {
    activeCall: false, recording: false, finalizing: false, transcriptionBusy: false,
    modelDownload: false, live: false, importing: false,
  };
  assert.equal(gateReason(idle), null);
  for (const key of Object.keys(idle)) assert.ok(gateReason({ ...idle, [key]: true }), key);
});

test('一覧の検査', () => {
  const list = (paths: string[], extra: object = {}): string => JSON.stringify({
    format: 1, app: 'CallStack', version: '1.0.0', files: paths.map((p) => ({ path: p, size: 1, sha256: SHA })), ...extra,
  });
  assert.equal(parseFileList(list([EXE, 'resources/a']), EXE).files.length, 2);
  for (const bad of [
    '../x', 'a/../x', '/x', 'C:/x', 'a//b', 'a\\b', 'data/data.json', 'DATA/x', '.callstack-old-1/a',
    '.callstack-update-work/a', 'callstack-update.ok', 'callstack-update.inprogress.json', 'CallStack.update.json',
    'callstack-files.json', 'a./b', 'callstack.EXE',
  ]) assert.throws(() => parseFileList(list([EXE, bad]), EXE), bad);
  assert.throws(() => parseFileList(list(['a', 'a/b', EXE]), EXE));
  assert.throws(() => parseFileList(list(['a']), EXE));
  assert.throws(() => parseFileList(list([EXE], { format: 2 }), EXE));
  assert.throws(() => parseFileList('{', EXE));
});

test('配布のスクリプト', async (t) => {
  const dir = await tempDir(t);
  write(dir, { [EXE]: 'x', 'data/data.json': '{}' });
  await assert.rejects(writeFileList(dir, '1.0.0'));
  fs.rmSync(path.join(dir, 'data'), { recursive: true });
  write(dir, { 'CallStack.update.json': '{}' });
  await assert.rejects(writeFileList(dir, '1.0.0'));

  const zip = path.join(dir, assetFileName('1.0.0'));
  fs.writeFileSync(zip, 'zip');
  const sha = await writeReleaseFiles(zip, '1.0.0');
  assert.equal(fs.readFileSync(`${zip}.sha256`, 'utf-8'), `${sha}  CallStack-1.0.0-win-x64.zip\n`);
  const latest = forManifest({ kind: 'folder', location: dir }, fs.readFileSync(path.join(dir, 'latest.json'), 'utf-8'));
  assert.equal(latest.sha256, sha);
});

test('起動引数（旧版の形を含む）', () => {
  const legacy = { installDir: 'a', stagingDir: 'b', oldPid: 1, relaunch: false, logFile: 'l', version: '1.0.0' };
  assert.deepEqual(parseApplyArg(['x', encodeApplyArg(legacy)]), legacy);
  assert.equal(parseApplyArg(['--callstack-apply-update=%%%']), null);
  const v2 = {
    protocol: 2 as const, installDir: 'a', workDir: 'w', stagingDir: 's', oldPid: 1, from: '', version: '1.0.0', pipe: 'p', logFile: 'l',
  };
  assert.deepEqual(parseApplyV2([encodeApplyV2(v2)]), v2);
  assert.equal(parseApplyV2([encodeApplyArg(legacy)]), null);
  assert.equal(parseUpdatedFrom(['x']), null);
  assert.equal(parseUpdatedFrom(['--updated-from=']), '');
  assert.equal(parseUpdatedFrom(['--updated-from=1.0.0']), '1.0.0');
  assert.equal(analyzeApplyLog('T apply start: v1\nT apply FAILED: x\n').outcome, 'failed');
  assert.equal(analyzeApplyLog('T apply start: v1\n').outcome, 'incomplete');
});
