import fs from 'node:fs';
import path from 'node:path';

/** 更新の記録（data/logs/update.log）。1MB を超えたら作り直す。記録の失敗で更新は止めない。 */
export function appendUpdateLog(file: string, message: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.rmSync(file);
    } catch { /* まだ無い */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf-8');
  } catch { /* 書けなくても続ける */ }
}
