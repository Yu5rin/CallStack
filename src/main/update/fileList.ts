import path from 'node:path';
import { PORTABLE_DATA_DIR_NAME } from '../dataLocation.ts';
import { COMPLETION_MARKER_FILE_NAME } from '../updateLeftoverPolicy.ts';
import { POLICY_FILE_NAME } from './policy.ts';
import { sha256File, type UpdateFs } from './updateFs.ts';

/**
 * 配布物の一覧 callstack-files.json（exe の横・ZIP に同梱。作るのは scripts/write-file-list.mjs）。
 * 入れ替えで動かすのは、この一覧にあるファイルだけ。利用者が置いたものには触れない。
 */
export const FILE_LIST_NAME = 'callstack-files.json';
export const WORK_DIR_NAME = '.callstack-update-work';
export const LEGACY_STAGING_DIR_NAME = '.callstack-update-staging';
export const BACKUP_DIR_PREFIX = '.callstack-old-';
export const IN_PROGRESS_MARKER_NAME = 'callstack-update.inprogress.json';
/** 差し替えの間だけ exe の横に置く説明（途中で止まると起動できないことがあるため） */
export const SWAP_GUIDE_NAME = 'CallStackの更新が途中で止まったときは.txt';

export interface FileEntry {
  /** `/` 区切りの相対パス */
  path: string;
  size: number;
  sha256: string;
}

export interface FileList {
  format: 1;
  app: 'CallStack';
  version: string;
  files: FileEntry[];
}

const RESERVED_TOP = new Set([
  PORTABLE_DATA_DIR_NAME, WORK_DIR_NAME, LEGACY_STAGING_DIR_NAME, COMPLETION_MARKER_FILE_NAME,
  IN_PROGRESS_MARKER_NAME, SWAP_GUIDE_NAME, POLICY_FILE_NAME, FILE_LIST_NAME,
].map((n) => n.toLowerCase()));

/** 一覧に載せてはいけない相対パスか（外へ出る・利用者のもの・更新が使う名前）。 */
export function isForbiddenPath(rel: string): boolean {
  if (!rel || rel.includes('\\') || rel.includes(':') || rel.includes('\0') || rel.startsWith('/')) return true;
  const seg = rel.split('/');
  // Windows は末尾の . や空白を落とすので、別の名前に化けないよう断る
  if (seg.some((s) => s === '' || s === '.' || s === '..' || /[. ]$/.test(s))) return true;
  const top = seg[0].toLowerCase();
  return RESERVED_TOP.has(top) || top.startsWith(BACKUP_DIR_PREFIX);
}

/** 読んで検査する。問題があれば、理由つきの例外。 */
export function parseFileList(text: string, exeName: string): FileList {
  const bad = (why: string): Error => new Error(`ファイルの一覧（${FILE_LIST_NAME}）が正しくありません：${why}`);
  let o: Partial<FileList>;
  try {
    o = JSON.parse(text.replace(/^\uFEFF/, '')) as Partial<FileList>;
  } catch {
    throw bad('JSON として読めません');
  }
  if (!o || o.format !== 1 || o.app !== 'CallStack') throw bad('形式が違います');
  if (typeof o.version !== 'string' || !o.version) throw bad('版がありません');
  if (!Array.isArray(o.files) || o.files.length === 0) throw bad('ファイルがありません');
  const seen = new Set<string>();
  for (const f of o.files) {
    if (!f || typeof f.path !== 'string' || !Number.isInteger(f.size) || f.size < 0
      || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) throw bad('項目の形が違います');
    if (isForbiddenPath(f.path)) throw bad(`使えないパスです（${f.path}）`);
    const key = f.path.toLowerCase();
    if (seen.has(key)) throw bad(`同じパスが重なっています（${f.path}）`);
    seen.add(key);
  }
  for (const key of seen) {
    const seg = key.split('/');
    for (let i = 1; i < seg.length; i++) {
      if (seen.has(seg.slice(0, i).join('/'))) throw bad(`ファイルとフォルダーが重なっています（${key}）`);
    }
  }
  if (!seen.has(exeName.toLowerCase())) throw bad(`${exeName} がありません`);
  return { format: 1, app: 'CallStack', version: o.version, files: o.files };
}

export async function readFileList(fs: UpdateFs, dir: string, exeName: string): Promise<FileList> {
  return parseFileList(await fs.promises.readFile(path.join(dir, FILE_LIST_NAME), 'utf-8'), exeName);
}

export function fullPath(dir: string, rel: string): string {
  return path.join(dir, ...rel.split('/'));
}

/** dir の下のファイル（`/` 区切り）。 */
export async function listTree(fs: UpdateFs, dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.promises.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await listTree(fs, dir, rel));
    else out.push(rel);
  }
  return out;
}

/** 一覧のすべてのファイルのサイズと SHA256 が合うか。合わないものの相対パスを返す（無ければ null）。 */
export async function findMismatch(fs: UpdateFs, dir: string, list: FileList): Promise<string | null> {
  for (const f of list.files) {
    const p = fullPath(dir, f.path);
    try {
      const st = await fs.promises.stat(p);
      if (!st.isFile() || st.size !== f.size || (await sha256File(fs, p)) !== f.sha256) return f.path;
    } catch {
      return f.path;
    }
  }
  return null;
}
