import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
// 一覧は配布で使うスクリプトで作る（スクリプトの出力を読む側で読めることも、ここで確かめる）
import { writeFileList } from '../../../../scripts/write-file-list.mjs';
import type { UpdateFs } from '../updateFs.ts';

export const EXE = 'CallStack.exe';

export async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cs-update-test-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

export function write(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
}

/** フォルダーの中身（相対パス → 内容）。 */
export function snapshot(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, snapshot(dir, rel));
    else out[rel] = fs.readFileSync(path.join(dir, rel), 'utf-8');
  }
  return out;
}

export const OLD_FILES = {
  [EXE]: 'exe 1.0.0',
  'resources/app.asar': 'app 1.0.0',
  'resources/old-only/gone.dll': 'gone',
  'same.txt': 'same',
};
export const NEW_FILES = {
  [EXE]: 'exe 1.1.0',
  'resources/app.asar': 'app 1.1.0',
  'locales/new.pak': 'new',
  'same.txt': 'same',
};
/** 利用者のもの。どの結果でも変わってはいけない */
export const USER_FILES = {
  'data/data.json': '{"記録":1}',
  'CallStack.update.json': '{}',
  'resources/whisper/main.exe': '手で置いた',
  'memo.txt': 'メモ',
};

export async function makeDist(dir: string, version: string, files: Record<string, string>): Promise<void> {
  write(dir, files);
  await writeFileList(dir, version);
}

/** 操作を1つだけ失敗させられる fs。 */
export function faultyFs(fail: (op: string, target: string) => boolean, code = 'EIO'): UpdateFs {
  const wrapped: Record<string, unknown> = { ...fs.promises };
  for (const op of ['rename', 'copyFile', 'mkdir', 'writeFile', 'open', 'unlink', 'rmdir'] as const) {
    const real = fs.promises[op] as (...a: unknown[]) => Promise<unknown>;
    wrapped[op] = async (...args: unknown[]) => {
      // rename と copyFile は行き先で、ほかは対象で判定する
      const target = String(op === 'rename' || op === 'copyFile' ? args[1] : args[0]);
      if (fail(op, target)) throw Object.assign(new Error(`${code}: 試験の失敗 ${op} ${target}`), { code });
      return real(...args);
    };
  }
  return { promises: wrapped, createReadStream: fs.createReadStream, createWriteStream: fs.createWriteStream } as unknown as UpdateFs;
}

/** 条件に最初に当たったときだけ true（巻き戻しの操作は通す）。 */
export function once(match: (op: string, target: string) => boolean): (op: string, target: string) => boolean {
  let done = false;
  return (op, target) => {
    if (done || !match(op, target)) return false;
    done = true;
    return true;
  };
}
