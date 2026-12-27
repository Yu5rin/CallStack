import path from 'node:path';
import * as updateLeftoverPolicy from '../updateLeftoverPolicy.ts';
import { planCarryOver, USER_PLACED_RESOURCE_DIRS } from '../updateCarryOver.ts';
import {
  BACKUP_DIR_PREFIX, IN_PROGRESS_MARKER_NAME, LEGACY_STAGING_DIR_NAME, WORK_DIR_NAME,
  findMismatch, fullPath, listTree, readFileList,
} from './fileList.ts';
import { BACKUP_README_NAME, isNewBackupName } from './swap.ts';
import { errText, pathExists, sleepMs, type UpdateFs } from './updateFs.ts';

/** 起動時の後始末。迷ったら消さない。 */
export interface CleanupOptions {
  fs: UpdateFs;
  installDir: string;
  execPath: string;
  resourcesPath: string;
  appVersion: string;
  exeName: string;
  log: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** このファイルがあるフォルダーは消さない */
const KEEP_FILE = 'callstack-keep';

/**
 * 戻り値: 途中で止まった更新が残っていれば、利用者に知らせる文。無ければ null。
 */
export async function cleanupAfterUpdate(o: CleanupOptions): Promise<string | null> {
  const { fs, installDir, log } = o;
  const marker = path.join(installDir, IN_PROGRESS_MARKER_NAME);
  let resolvedByHand = false;

  if (await pathExists(fs, marker)) {
    let state: string | undefined;
    let backupName = '';
    try {
      const m = JSON.parse(await fs.promises.readFile(marker, 'utf-8')) as { state?: string; backupDir?: string };
      state = m.state;
      backupName = m.backupDir ? path.basename(m.backupDir) : '';
    } catch { /* 書きかけ。途中として扱う */ }
    if (state !== 'done' && state !== 'restored') {
      let consistent = false;
      try {
        const list = await readFileList(fs, installDir, o.exeName);
        consistent = list.version === o.appVersion && (await findMismatch(fs, installDir, list)) === null;
      } catch { /* 合わない扱い */ }
      if (!consistent) {
        const where = backupName ? path.join(installDir, backupName) : installDir;
        log(`更新が途中で止まった目印があり、ファイルがそろっていません: ${where}`);
        return `前の更新が途中で止まっています。CallStack を終了し、次の場所の「${BACKUP_README_NAME}」に従って直してください。\n${where}`;
      }
      log('途中の目印がありますが、ファイルはそろっているため、直したものとして扱います');
      resolvedByHand = true;
    }
    await fs.promises.unlink(marker).catch((err) => log(`目印を消せませんでした: ${errText(err)}`));
  }

  const sleep = o.sleep ?? sleepMs;
  /** 適用する役が終わり切っていないことがあるので、数回やり直す。だめなら次回。 */
  const remove = async (dir: string): Promise<void> => {
    for (let i = 0; i < 5; i++) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (i === 4) log(`消せませんでした（次回また試みます）: ${dir}: ${errText(err)}`);
        else await sleep(2000);
      }
    }
  };

  const markerPath = path.join(installDir, updateLeftoverPolicy.COMPLETION_MARKER_FILE_NAME);
  const markerExists = await pathExists(fs, markerPath);

  /** 旧版が作った退避は、完了の目印と経過時間の方針に従う */
  const cleanupLegacyBackup = async (dir: string): Promise<void> => {
    let backupAgeMs: number | null = null;
    let currentExeIsNewerThanBackup = false;
    try {
      const [b, e] = await Promise.all([fs.promises.stat(dir), fs.promises.stat(o.execPath)]);
      backupAgeMs = Date.now() - b.mtimeMs;
      currentExeIsNewerThanBackup = e.mtimeMs >= b.mtimeMs;
    } catch { /* 読めなければ残す側 */ }
    const action = updateLeftoverPolicy.decide({ oldInstallDirExists: true, markerExists, backupAgeMs, currentExeIsNewerThanBackup });
    if (action === 'DeleteBackups' || action === 'DeleteStaleBackups') await remove(dir);
    else log(`入れ替えが完了したか確認できないため残します: ${dir}`);
  };

  const entries = await fs.promises.readdir(installDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(BACKUP_DIR_PREFIX)) continue;
    const dir = path.join(installDir, e.name);
    if (!isNewBackupName(e.name)) {
      await cleanupLegacyBackup(dir);
      continue;
    }
    if (await pathExists(fs, path.join(dir, KEEP_FILE))) continue;
    if (resolvedByHand) {
      // 元の場所に無いファイルが退避に残っていたら、利用者のものかもしれないので消さない
      let orphan = false;
      for (const rel of await listTree(fs, dir).catch(() => [] as string[])) {
        if (rel !== BACKUP_README_NAME && !(await pathExists(fs, fullPath(installDir, rel)))) orphan = true;
      }
      if (orphan) {
        await fs.promises.writeFile(path.join(dir, KEEP_FILE), '', 'utf-8').catch(() => {});
        log(`元の場所に無いファイルがあるため残します: ${dir}`);
        continue;
      }
    }
    await remove(dir);
  }

  const work = path.join(installDir, WORK_DIR_NAME);
  if (await pathExists(fs, work)) await remove(work);

  const legacyStaging = path.join(path.dirname(installDir), LEGACY_STAGING_DIR_NAME);
  const runningFromStaging = path.resolve(o.execPath).toLowerCase().startsWith(path.resolve(legacyStaging).toLowerCase() + path.sep);
  if (!runningFromStaging && (await pathExists(fs, legacyStaging))) await remove(legacyStaging);

  // 旧方式（〜2.10.0）の隣の <インストール先>.old。手で置いた whisper.cpp を引き継げるまでは消さない
  const oldDir = `${installDir}.old`;
  if (await pathExists(fs, oldDir)) {
    if (await carryOver(o, oldDir)) await cleanupLegacyBackup(oldDir);
    else log(`引き継げないファイルがあるため残します: ${oldDir}`);
  }

  if (markerExists) {
    const left = (await fs.promises.readdir(installDir).catch(() => [] as string[]))
      .some((n) => n.startsWith(BACKUP_DIR_PREFIX) && !isNewBackupName(n))
      || (await pathExists(fs, oldDir));
    if (!left) await fs.promises.unlink(markerPath).catch(() => {});
  }
  return null;
}

/** 旧フォルダーから、利用者が resources/whisper に手で置いたものを移す。取りこぼしが無ければ true。 */
export async function carryOver(o: CleanupOptions, oldDir: string): Promise<boolean> {
  const { fs } = o;
  const rel = path.relative(o.installDir, o.resourcesPath);
  let ok = true;
  for (const sub of USER_PLACED_RESOURCE_DIRS) {
    const from = path.join(oldDir, rel, sub);
    const to = path.join(o.resourcesPath, sub);
    const oldEntries = await fs.promises.readdir(from).catch(() => null);
    if (!oldEntries) continue;
    const newEntries = await fs.promises.readdir(to).catch(() => [] as string[]);
    for (const name of planCarryOver(oldEntries, newEntries, true)) {
      try {
        await fs.promises.mkdir(to, { recursive: true });
        await fs.promises.rename(path.join(from, name), path.join(to, name));
      } catch (err) {
        ok = false;
        o.log(`引き継げませんでした: resources/${sub}/${name}: ${errText(err)}`);
      }
    }
  }
  return ok;
}
