import type * as NodeFs from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * 更新で使うファイル操作。本番は asar の扱いが入らない original-fs を、テストは node:fs を渡す
 * （配布物には resources/app.asar が含まれ、electron の node:fs ではアーカイブ扱いになるため）。
 */
export type UpdateFs = Pick<typeof NodeFs, 'promises' | 'createReadStream' | 'createWriteStream'>;

export function sha256File(fs: UpdateFs, file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function pathExists(fs: UpdateFs, p: string): Promise<boolean> {
  return fs.promises.lstat(p).then(() => true, () => false);
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
