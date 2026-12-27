import path from 'node:path';
import { FILE_LIST_NAME, findMismatch, listTree, readFileList, type FileList } from './fileList.ts';
import { pathExists, sha256File, type UpdateFs } from './updateFs.ts';

/** ダウンロードした配布物の照合と展開、共有フォルダーからの写し。 */
export const STALL_MS = 60_000;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

export type Progress = (received: number, total: number | null) => void;

/** 全体の時間では区切らず、データが届かない状態が続いたら打ち切る。 */
export function copyWithStall(
  fs: UpdateFs, src: string, dest: string,
  o: { onProgress?: Progress; stallMs?: number; maxBytes?: number } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    let total: number | null = null;
    let received = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const read = fs.createReadStream(src);
    const write = fs.createWriteStream(dest);
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!err) {
        resolve();
        return;
      }
      read.destroy();
      write.destroy();
      void fs.promises.rm(dest, { force: true }).catch(() => {});
      reject(err);
    };
    const touch = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error('時間内にデータが届きませんでした')), o.stallMs ?? STALL_MS);
    };
    touch();
    fs.promises.stat(src).then((s) => { total = s.size; }, () => {});
    read.on('data', (chunk) => {
      if (settled) return;
      received += chunk.length;
      if (received > (o.maxBytes ?? MAX_DOWNLOAD_BYTES)) {
        finish(new Error('配布物が大きすぎるため中止しました'));
        return;
      }
      touch();
      o.onProgress?.(received, total);
    });
    read.on('error', finish);
    write.on('error', finish);
    write.on('close', () => finish());
    read.pipe(write);
  });
}

/**
 * 照合 → 展開 → 一覧の確認。失敗したら例外。ZIP はどちらでも消す。照合を省く道は作らない。
 */
export async function stagePackage(o: {
  fs: UpdateFs;
  zipPath: string;
  newDir: string;
  sha256: string | null;
  version: string;
  exeName: string;
  extract: (zip: string, dest: string) => Promise<void>;
}): Promise<FileList> {
  const { fs, zipPath, newDir } = o;
  try {
    if (!o.sha256) throw new Error('照合値（SHA256）を取得できないため、更新を中止しました。');
    if ((await sha256File(fs, zipPath)) !== o.sha256.toLowerCase()) {
      throw new Error('ダウンロードしたファイルの照合値（SHA256）が一致しません。更新を中止しました。');
    }
    await fs.promises.mkdir(newDir, { recursive: true });
    await o.extract(zipPath, newDir);

    // 1段包まれていれば引き上げる
    if (!(await pathExists(fs, path.join(newDir, FILE_LIST_NAME)))) {
      const entries = await fs.promises.readdir(newDir, { withFileTypes: true });
      if (entries.length === 1 && entries[0].isDirectory()) {
        const inner = path.join(newDir, entries[0].name);
        for (const name of await fs.promises.readdir(inner)) {
          await fs.promises.rename(path.join(inner, name), path.join(newDir, name));
        }
        await fs.promises.rmdir(inner);
      }
    }

    const list = await readFileList(fs, newDir, o.exeName);
    if (list.version !== o.version) throw new Error(`配布物の版（${list.version}）が、確認した版（${o.version}）と違います。`);
    const mismatch = await findMismatch(fs, newDir, list);
    if (mismatch) throw new Error(`配布物の中身が一覧と合いません（${mismatch}）。`);
    const known = new Set([FILE_LIST_NAME, ...list.files.map((f) => f.path)].map((p) => p.toLowerCase()));
    const extra = (await listTree(fs, newDir)).find((p) => !known.has(p.toLowerCase()));
    if (extra) throw new Error(`配布物に一覧に無いファイルがあります（${extra}）。`);
    return list;
  } finally {
    await fs.promises.rm(zipPath, { force: true }).catch(() => {});
  }
}
