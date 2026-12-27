import path from 'node:path';
import {
  BACKUP_DIR_PREFIX, FILE_LIST_NAME, IN_PROGRESS_MARKER_NAME, SWAP_GUIDE_NAME, findMismatch, fullPath, listTree, readFileList,
} from './fileList.ts';
import { BACKUP_README_NAME, isNewBackupName } from './swap.ts';
import { errCode, errText, pathExists, type UpdateFs } from './updateFs.ts';

/** 「途中」の目印が残っているときの判定。起動時の後始末と、旧版の引数での適用が同じものを使う。 */

/** このファイルがある退避フォルダーは消さない */
export const KEEP_FILE = 'callstack-keep';

export interface MarkerOptions {
  fs: UpdateFs;
  installDir: string;
  exeName: string;
  /** 一覧の版がこれなら合っているとみなす。from と to は目印の中身 */
  versionOk: (version: string, from: string, to: string) => boolean;
  log: (msg: string) => void;
  /** 一覧の無い導入先（旧版）では、退避が空なら解決とみなす（旧版の引数での適用だけが使う） */
  allowEmptyBackup?: boolean;
}

/**
 * 目印が指す退避に、説明以外のファイルが残っていない（またはフォルダーが無い）か。
 * 信用するのは導入先の直下の、この方式の名前の退避だけ。わからなければ false。
 */
async function backupIsEmpty(o: MarkerOptions, backupDir: string | undefined): Promise<boolean> {
  if (!backupDir || !isNewBackupName(path.basename(backupDir))) return false;
  const dir = path.resolve(backupDir);
  if (path.dirname(dir) !== path.resolve(o.installDir)) return false;
  try {
    return (await listTree(o.fs, dir)).every((rel) => rel === BACKUP_README_NAME);
  } catch (err) {
    return errCode(err) === 'ENOENT';
  }
}

/**
 * none: 目印が無い／cleared: 済んでいた、または手で直してあったので目印を消した／
 * broken: ファイルがそろっていないので残した（where は直し方の説明がある場所）
 */
export async function resolveMarker(o: MarkerOptions): Promise<{ state: 'none' | 'cleared' } | { state: 'broken'; where: string }> {
  const { fs, installDir, log } = o;
  const marker = path.join(installDir, IN_PROGRESS_MARKER_NAME);
  if (!(await pathExists(fs, marker))) return { state: 'none' };

  let m: { state?: string; backupDir?: string; from?: string; to?: string } = {};
  try {
    m = JSON.parse(await fs.promises.readFile(marker, 'utf-8')) as typeof m;
  } catch { /* 書きかけ。途中として扱う */ }

  if (m.state !== 'done' && m.state !== 'restored') {
    let consistent = false;
    try {
      const list = await readFileList(fs, installDir, o.exeName);
      consistent = o.versionOk(list.version, m.from ?? '', m.to ?? '')
        && (await findMismatch(fs, installDir, list)) === null;
    } catch { /* 合わない扱い */ }
    const nothingLeft = !consistent && !!o.allowEmptyBackup
      && !(await pathExists(fs, path.join(installDir, FILE_LIST_NAME)))
      && (await backupIsEmpty(o, m.backupDir));
    if (nothingLeft) log('途中の目印がありますが、退避に戻すものが無いため、戻し終えたものとして扱います');
    if (!consistent && !nothingLeft) {
      return { state: 'broken', where: m.backupDir ? path.join(installDir, path.basename(m.backupDir)) : installDir };
    }
    if (consistent) log('途中の目印がありますが、ファイルはそろっているため、直したものとして扱います');
    await keepOrphanBackups(o);
  }
  await fs.promises.unlink(marker).catch((err) => log(`目印を消せませんでした: ${errText(err)}`));
  await fs.promises.unlink(path.join(installDir, SWAP_GUIDE_NAME)).catch(() => {});
  return { state: 'cleared' };
}

/** 元の場所に無いファイルが退避に残っていたら、利用者のものかもしれないので消さない印を付ける。 */
async function keepOrphanBackups(o: MarkerOptions): Promise<void> {
  const { fs, installDir, log } = o;
  for (const e of await fs.promises.readdir(installDir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !e.name.startsWith(BACKUP_DIR_PREFIX) || !isNewBackupName(e.name)) continue;
    const dir = path.join(installDir, e.name);
    let orphan = false;
    for (const rel of await listTree(fs, dir).catch(() => [] as string[])) {
      if (rel !== BACKUP_README_NAME && !(await pathExists(fs, fullPath(installDir, rel)))) orphan = true;
    }
    if (orphan) {
      await fs.promises.writeFile(path.join(dir, KEEP_FILE), '', 'utf-8').catch(() => {});
      log(`元の場所に無いファイルがあるため残します: ${dir}`);
    }
  }
}
