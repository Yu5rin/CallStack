// Windows の配布物を作る（npm run dist:win。先に npm run build を済ませてある前提）。
//   1. electron-builder で展開された形（win-unpacked）を作る
//   2. その中へファイル一覧を書く
//   3. 同じ中身を ZIP にする
//   4. .sha256 と latest.json を書く
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileList } from './write-file-list.mjs';
import { writeReleaseFiles } from './write-release-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8'));
const cli = createRequire(import.meta.url).resolve('electron-builder/cli.js');

function builder(args) {
  const r = spawnSync(process.execPath, [cli, ...args, '--publish', 'never'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const out = path.join(root, 'release', version);
const unpacked = path.join(out, 'win-unpacked');
// 前に作ったものや、試しに起動してできた data を混ぜない
rmSync(unpacked, { recursive: true, force: true });
builder(['--win', 'dir']);
await writeFileList(unpacked, version);
builder(['--win', 'zip', '--prepackaged', unpacked]);
await writeReleaseFiles(path.join(out, `CallStack-${version}-win-x64.zip`), version);
