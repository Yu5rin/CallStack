// 配布物のファイル一覧（callstack-files.json）を書く。
//   node scripts/write-file-list.mjs <win-unpacked のフォルダー> <版> [exe 名]
// 更新の適用は、この一覧に載ったファイルだけを入れ替える。版が 1 つでもずれた一覧や、
// データフォルダー・利用者の更新設定が混ざった配布物は作らない。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FILE_LIST_NAME = 'callstack-files.json';

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function walk(root, rel, out) {
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    const lower = child.toLowerCase();
    if (lower === 'data' || lower === 'callstack.update.json') {
      throw new Error(`配布物に入れてはいけないものがあります: ${child}`);
    }
    if (entry.isDirectory()) await walk(root, child, out);
    else if (entry.isFile()) out.push(child);
    else throw new Error(`通常のファイルではないものがあります: ${child}`);
  }
}

export async function writeFileList(dir, version, exeName = 'CallStack.exe') {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版の形が不正です: ${version}`);
  const names = [];
  await walk(dir, '', names);
  const listed = names.filter((n) => n !== FILE_LIST_NAME).sort();
  if (!listed.includes(exeName)) throw new Error(`${exeName} がありません: ${dir}`);
  const files = [];
  for (const name of listed) {
    const full = path.join(dir, name);
    files.push({ path: name, size: (await stat(full)).size, sha256: await sha256(full) });
  }
  await writeFile(
    path.join(dir, FILE_LIST_NAME),
    `${JSON.stringify({ format: 1, app: 'CallStack', version, files }, null, 1)}\n`,
    'utf-8',
  );
  return files.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, version, exeName] = process.argv.slice(2);
  if (!dir || !version) {
    console.error('使い方: node scripts/write-file-list.mjs <フォルダー> <版> [exe 名]');
    process.exit(1);
  }
  const count = await writeFileList(dir, version, exeName);
  console.log(`${FILE_LIST_NAME}: ${count} 件`);
}
