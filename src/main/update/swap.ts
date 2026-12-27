import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { COMPLETION_MARKER_FILE_NAME } from '../updateLeftoverPolicy.ts';
import { PORTABLE_DATA_DIR_NAME } from '../dataLocation.ts';
import {
  BACKUP_DIR_PREFIX, FILE_LIST_NAME, IN_PROGRESS_MARKER_NAME, SWAP_GUIDE_NAME, WORK_DIR_NAME, fullPath,
  type FileList,
} from './fileList.ts';
import { errCode, errText, pathExists, sha256File, sleepMs, type UpdateFs } from './updateFs.ts';

/**
 * 入れ替えの本体。インストール先の「一覧にあるファイル」だけを扱う。2段階で行う。
 *   準備  : 新しいファイルを作業フォルダーの place へ複写して照合する（インストール先の既存ファイルには触れない）
 *   差し替え: ファイルごとに「旧→退避」「place→本番」を続けて行う。複写しないので短く、途中で落ちても
 *             同時に欠けるファイルは1つまで
 * どの段階で失敗しても、元の版に戻す。electron に依存しない。
 */

export const BACKUP_README_NAME = '更新が途中で止まったときは.txt';
const BACKUP_README = [
  '更新の入れ替えが途中で止まった場合は、次のどちらかで直してください。CallStack を終了してから行います。',
  '',
  '  1. このフォルダーの中身（この説明を除く）を、1つ上のフォルダーの同じ場所へ戻し、',
  '     そのあと 1つ上のフォルダーの callstack-update.inprogress.json を消す',
  '  2. 新しい版の ZIP を、1つ上のフォルダーへ上書きで展開する（data フォルダーは消さない・上書きしない）',
  '',
  '記録・録音・設定は data フォルダーにあり、更新では動かしません。',
  '',
].join('\r\n');

/** 差し替える前の新しいファイルを置く場所（作業フォルダーの中） */
export const PLACE_DIR_NAME = 'place';

export interface SwapOptions {
  fs: UpdateFs;
  installDir: string;
  /** 展開して照合した新しい版のフォルダー */
  newDir: string;
  /** 今の一覧。旧来の引数での適用では null（新しい一覧にあるファイルで上書きされるものだけを退避する） */
  oldList: FileList | null;
  newList: FileList;
  exeName: string;
  from: string;
  to: string;
  log: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  retryTotalMs?: number;
  caseInsensitive?: boolean;
}

export interface SwapState {
  backupDir: string;
  /** 退避したもの（相対パス） */
  moved: string[];
  /** 新しく置いたもの（相対パス） */
  placed: string[];
  /** 新しく作ったフォルダー（相対パス） */
  createdDirs: string[];
  /** 触った順（相対パス、重複なし）。巻き戻しはこの逆順 */
  order: string[];
}

export type SwapResult =
  | { ok: true; state: SwapState }
  | { ok: false; error: string; restored: boolean; backupDir: string | null };

const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY']);

async function retry<T>(o: SwapOptions, label: string, op: () => Promise<T>): Promise<T> {
  const total = o.retryTotalMs ?? 30_000;
  const sleep = o.sleep ?? sleepMs;
  let waited = 0;
  let delay = 250;
  for (;;) {
    try {
      return await op();
    } catch (err) {
      const code = errCode(err);
      if (!code || !RETRYABLE.has(code) || waited >= total) throw err;
      o.log(`再試行 ${label}: ${code}`);
      const d = Math.min(delay, total - waited);
      await sleep(d);
      waited += d;
      delay = Math.min(delay * 2, 2000);
    }
  }
}

/** 書いてから fsync する（電源断で目印が空にならないように）。 */
async function writeDurable(fs: UpdateFs, file: string, text: string): Promise<void> {
  const handle = await fs.promises.open(file, 'w');
  try {
    await handle.writeFile(text, 'utf-8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function makeBackupDirName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
  return `${BACKUP_DIR_PREFIX}${stamp}-${randomBytes(4).toString('hex')}`;
}

/** この方式が作った退避フォルダーの名前か（旧版が作ったものと区別する）。 */
export function isNewBackupName(name: string): boolean {
  return /^\.callstack-old-\d{8}T\d{6}-[0-9a-f]{8}$/.test(name);
}

function markerText(o: SwapOptions, backupDir: string, state?: 'done' | 'restored'): string {
  return JSON.stringify({
    format: 1, from: o.from, to: o.to, backupDir, startedAt: (o.now?.() ?? new Date()).toISOString(), state,
  });
}

/** exe の横の説明。書けなくても入れ替えは続ける。 */
async function writeGuide(o: SwapOptions, backupDir: string): Promise<void> {
  const text = [
    'CallStack の更新の入れ替えが途中で止まった場合は、次のどちらかで直してください。CallStack を終了してから行います。',
    '',
    `  1. フォルダー「${path.basename(backupDir)}」の中身（説明の txt を除く）を、このフォルダーの同じ場所へ戻し、`,
    `     そのあと ${IN_PROGRESS_MARKER_NAME} を消す`,
    '  2. 新しい版の ZIP を、このフォルダーへ上書きで展開する（data フォルダーは消さない・上書きしない）',
    '',
    '直ったら、このファイルは消してかまいません。記録・録音・設定は data フォルダーにあり、更新では動かしません。',
    '',
  ].join('\r\n');
  await o.fs.promises.writeFile(path.join(o.installDir, SWAP_GUIDE_NAME), `\uFEFF${text}`, 'utf-8')
    .catch((err) => o.log(`説明を書けませんでした: ${errText(err)}`));
}

/** 説明は消せなくてもよい。 */
async function removeGuide(o: SwapOptions): Promise<void> {
  await o.fs.promises.unlink(path.join(o.installDir, SWAP_GUIDE_NAME)).catch((err) => {
    if (errCode(err) !== 'ENOENT') o.log(`説明を消せませんでした: ${errText(err)}`);
  });
}

const placeDirOf = (o: SwapOptions): string => path.join(o.installDir, WORK_DIR_NAME, PLACE_DIR_NAME);

/** place を消す。作業フォルダーは空のときだけ消す（中の new は残す）。 */
async function removePlace(o: SwapOptions): Promise<void> {
  await o.fs.promises.rm(placeDirOf(o), { recursive: true, force: true })
    .catch((err) => o.log(`準備のフォルダーを消せませんでした: ${errText(err)}`));
  await o.fs.promises.rmdir(path.join(o.installDir, WORK_DIR_NAME)).catch(() => {});
}

/** 新しいファイルを place へ複写し、ディスクへ書き切ってから照合する。 */
async function prepare(o: SwapOptions): Promise<void> {
  const { fs, newDir } = o;
  const place = placeDirOf(o);
  await fs.promises.rm(place, { recursive: true, force: true });
  const listSource = path.join(newDir, FILE_LIST_NAME);
  const list = {
    path: FILE_LIST_NAME,
    size: (await fs.promises.stat(listSource)).size,
    sha256: await sha256File(fs, listSource),
  };
  for (const f of [...o.newList.files, list]) {
    const to = fullPath(place, f.path);
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await retry(o, `準備 ${f.path}`, () => fs.promises.copyFile(fullPath(newDir, f.path), to));
    const handle = await fs.promises.open(to, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const st = await fs.promises.stat(to);
    if (st.size !== f.size || (await sha256File(fs, to)) !== f.sha256) throw new Error(`複写した内容が違います: ${f.path}`);
  }
}

/** 親フォルダーを1段ずつ作り、作ったものを覚える。 */
async function makeParents(o: SwapOptions, root: string, rel: string, created: string[] | null): Promise<void> {
  const seg = rel.split('/');
  for (let i = 1; i < seg.length; i++) {
    const sub = seg.slice(0, i).join('/');
    try {
      await o.fs.promises.mkdir(fullPath(root, sub));
      created?.push(sub);
    } catch (err) {
      if (errCode(err) !== 'EEXIST') throw err;
    }
  }
}

const parentDirs = (rels: string[]): string[] => {
  const set = new Set<string>();
  for (const rel of rels) {
    const seg = rel.split('/');
    for (let i = 1; i < seg.length; i++) set.add(seg.slice(0, i).join('/'));
  }
  return [...set].sort((a, b) => b.split('/').length - a.split('/').length);
};

/** 空のフォルダーだけを消す（中身があれば残る）。 */
async function removeEmpty(o: SwapOptions, root: string, dirs: string[]): Promise<void> {
  for (const d of dirs) await o.fs.promises.rmdir(fullPath(root, d)).catch(() => {});
}

/** 下の空のフォルダーを消し、中身が無ければ true。ファイルには触れない。 */
async function pruneEmptyDirs(o: SwapOptions, dir: string): Promise<boolean> {
  let empty = true;
  for (const e of await o.fs.promises.readdir(dir, { withFileTypes: true })) {
    const child = path.join(dir, e.name);
    if (e.isDirectory() && (await pruneEmptyDirs(o, child))) await o.fs.promises.rmdir(child).catch(() => {});
    else if (e.name !== BACKUP_README_NAME) empty = false;
  }
  return empty;
}

/** 退避フォルダーが説明と空のフォルダーだけなら消す。消せなくてもよい。 */
async function removeEmptyBackup(o: SwapOptions, state: SwapState): Promise<void> {
  try {
    if (!(await pruneEmptyDirs(o, state.backupDir))) return;
    await o.fs.promises.unlink(path.join(state.backupDir, BACKUP_README_NAME)).catch((err) => {
      if (errCode(err) !== 'ENOENT') throw err;
    });
    await o.fs.promises.rmdir(state.backupDir);
  } catch (err) {
    o.log(`空の退避フォルダーを消せませんでした: ${errText(err)}`);
  }
}

/** 目印を消す。消せなければ、済んだことを書き込む。どちらもだめでも失敗にはしない。 */
async function clearMarker(o: SwapOptions, backupDir: string, state: 'done' | 'restored'): Promise<void> {
  const marker = path.join(o.installDir, IN_PROGRESS_MARKER_NAME);
  try {
    await o.fs.promises.unlink(marker);
  } catch (err) {
    if (errCode(err) === 'ENOENT') return;
    o.log(`目印を消せませんでした: ${errText(err)}`);
    await writeDurable(o.fs, marker, markerText(o, backupDir, state))
      .catch((e) => o.log(`目印を書き換えられませんでした: ${errText(e)}`));
  }
}

export async function applySwap(o: SwapOptions): Promise<SwapResult> {
  const { fs, installDir, newDir } = o;
  const ci = o.caseInsensitive ?? process.platform === 'win32';
  const key = (s: string): string => (ci ? s.toLowerCase() : s);
  const exe = o.newList.files.find((f) => f.path.toLowerCase() === o.exeName.toLowerCase());
  const fail = (error: string): SwapResult => ({ ok: false, error, restored: true, backupDir: null });

  const union = new Map<string, string>();
  for (const f of [...(o.oldList?.files ?? []), ...o.newList.files]) union.set(key(f.path), f.path);
  // data は一覧の検査で入らないが、ここでも断る
  if ([...union.keys()].some((k) => k.split('/')[0].toLowerCase() === PORTABLE_DATA_DIR_NAME)) {
    return fail('一覧に data フォルダーが含まれています');
  }
  if (!exe) return fail(`新しい版に ${o.exeName} がありません`);
  if (await pathExists(fs, path.join(installDir, IN_PROGRESS_MARKER_NAME))) {
    return fail('前の更新が途中で止まった目印が残っています');
  }
  for (const f of [...o.newList.files, { path: FILE_LIST_NAME }]) {
    const st = await fs.promises.lstat(fullPath(installDir, f.path)).catch(() => null);
    if (st?.isDirectory()) return fail(`同じ名前のフォルダーがあります: ${f.path}`);
  }

  try {
    await prepare(o);
  } catch (err) {
    await removePlace(o);
    return fail(`入れ替えの準備ができません: ${errText(err)}`);
  }

  const state: SwapState = {
    backupDir: path.join(installDir, makeBackupDirName(o.now?.() ?? new Date())),
    moved: [], placed: [], createdDirs: [], order: [],
  };
  try {
    await fs.promises.mkdir(state.backupDir);
    await fs.promises.writeFile(path.join(state.backupDir, BACKUP_README_NAME), `\uFEFF${BACKUP_README}`, 'utf-8');
    await writeDurable(fs, path.join(installDir, IN_PROGRESS_MARKER_NAME), markerText(o, state.backupDir));
  } catch (err) {
    await fs.promises.unlink(path.join(installDir, IN_PROGRESS_MARKER_NAME)).catch(() => {});
    await removeEmptyBackup(o, state);
    await removePlace(o);
    return fail(`入れ替えの準備ができません: ${errText(err)}`);
  }
  await writeGuide(o, state.backupDir);

  const move = async (rel: string): Promise<void> => {
    const from = fullPath(installDir, rel);
    const st = await fs.promises.lstat(from).catch((err) => {
      if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return null;
      throw err;
    });
    if (!st || st.isDirectory()) return;
    await makeParents(o, state.backupDir, rel, null);
    await retry(o, `退避 ${rel}`, () => fs.promises.rename(from, fullPath(state.backupDir, rel)));
    state.moved.push(rel);
    state.order.push(rel);
  };
  /** 旧を退避し、続けて新しいものを本番へ移す。 */
  const replace = async (rel: string): Promise<void> => {
    await makeParents(o, installDir, rel, state.createdDirs);
    await move(union.get(key(rel))!);
    state.placed.push(rel); // 途中で失敗しても消せるよう、先に覚える
    if (!state.order.includes(rel)) state.order.push(rel);
    await retry(o, `差し替え ${rel}`, () => fs.promises.rename(fullPath(placeDirOf(o), rel), fullPath(installDir, rel)));
  };

  try {
    const last = new Set([key(exe.path), key(FILE_LIST_NAME)]);
    for (const f of o.newList.files) if (!last.has(key(f.path))) await replace(f.path);
    // 新しい一覧に無くなった旧ファイルは、新しいファイルがそろってから退避する
    const keep = new Set(o.newList.files.map((f) => key(f.path)));
    for (const [k, rel] of union) if (!keep.has(k) && !last.has(k)) await move(rel);
    union.set(key(FILE_LIST_NAME), FILE_LIST_NAME);
    await replace(FILE_LIST_NAME);
    await replace(exe.path); // exe は最後
    await removeEmpty(o, installDir, parentDirs(state.moved));
    await removePlace(o);
    return { ok: true, state };
  } catch (err) {
    const error = errText(err);
    o.log(`入れ替えに失敗: ${error}`);
    const back = await rollbackSwap(o, state);
    await removePlace(o);
    return { ok: false, error, restored: back.restored, backupDir: back.restored ? null : state.backupDir };
  }
}

/** 新しく置いたものを消し、退避を全部戻す。1ファイルずつ行い、1つ失敗しても残りは続ける。 */
export async function rollbackSwap(o: SwapOptions, state: SwapState): Promise<{ restored: boolean; errors: string[] }> {
  const { fs, installDir } = o;
  const errors: string[] = [];
  // 戻している間に止まっても分かるよう、目印を置き直す（commit の後の巻き戻しもある）
  await writeDurable(fs, path.join(installDir, IN_PROGRESS_MARKER_NAME), markerText(o, state.backupDir))
    .catch((e) => o.log(`目印を書けませんでした: ${errText(e)}`));
  await writeGuide(o, state.backupDir);
  await fs.promises.unlink(path.join(installDir, COMPLETION_MARKER_FILE_NAME)).catch(() => {});

  // 差し替えた順の逆に、ファイルごとに「新しいものを消す → 退避から戻す」を続けて行う
  //（途中で落ちても、欠けるのは同時に1つまで）
  const placed = new Set(state.placed);
  const moved = new Set(state.moved);
  for (const rel of [...state.order].reverse()) {
    if (placed.has(rel)) {
      try {
        await retry(o, `取り消し ${rel}`, () => fs.promises.unlink(fullPath(installDir, rel)));
      } catch (err) {
        if (errCode(err) !== 'ENOENT') errors.push(`${rel}: ${errText(err)}`);
      }
    }
    if (moved.has(rel)) {
      try {
        await makeParents(o, installDir, rel, null);
        await retry(o, `復元 ${rel}`, () => fs.promises.rename(fullPath(state.backupDir, rel), fullPath(installDir, rel)));
      } catch (err) {
        errors.push(`${rel}: ${errText(err)}`);
      }
    }
  }
  await removeEmpty(o, installDir, [...state.createdDirs].reverse());

  if (errors.length > 0) {
    o.log(`元に戻せないファイルがあります（退避 '${state.backupDir}' を残します）: ${errors.join(' / ')}`);
    return { restored: false, errors };
  }
  await clearMarker(o, state.backupDir, 'restored');
  await removeGuide(o);
  await removeEmptyBackup(o, state);
  o.log('元の版に戻しました');
  return { restored: true, errors };
}

/** 入れ替えが済んだことを残す。失敗しても、入れ替え自体は成功のまま。 */
export async function commitSwap(o: SwapOptions, state: SwapState): Promise<void> {
  await o.fs.promises.writeFile(
    path.join(o.installDir, COMPLETION_MARKER_FILE_NAME), `${o.to}\n${(o.now?.() ?? new Date()).toISOString()}\n`, 'utf-8',
  ).catch((err) => o.log(`完了の目印を書けませんでした: ${errText(err)}`));
  await clearMarker(o, state.backupDir, 'done');
  await removeGuide(o);
}
