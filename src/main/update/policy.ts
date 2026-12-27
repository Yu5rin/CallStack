import fs from 'node:fs';
import path from 'node:path';

/**
 * 管理者が exe の横に置く CallStack.update.json。ここで決めた項目は利用者の設定より優先する。
 * 例: { "source": "\\\\fileserver\\tools\\CallStack", "checkOnStartup": true, "disabled": false }
 */
export const POLICY_FILE_NAME = 'CallStack.update.json';

export interface UpdatePolicy {
  source: string | null;
  checkOnStartup: boolean | null;
  disabled: boolean;
  /** 読めない・壊れている（安全側に倒して更新を止める）。 */
  broken: boolean;
}

const BROKEN: UpdatePolicy = { source: null, checkOnStartup: false, disabled: true, broken: true };

/** // と /* *\/ のコメント、末尾のカンマを取り除く（文字列の中は触らない）。 */
function toStrictJson(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_all, str: string | undefined) => str ?? ' ')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_all, str: string | undefined) => str ?? '');
}

export function parsePolicy(text: string): UpdatePolicy {
  try {
    const o: unknown = JSON.parse(toStrictJson(text));
    if (!o || typeof o !== 'object' || Array.isArray(o)) return BROKEN;
    const r = o as Record<string, unknown>;
    return {
      source: typeof r.source === 'string' ? r.source : null,
      checkOnStartup: typeof r.checkOnStartup === 'boolean' ? r.checkOnStartup : null,
      disabled: r.disabled === true,
      broken: false,
    };
  } catch {
    return BROKEN;
  }
}

/** ファイルが無ければ null。毎回読み直す。 */
export function loadPolicy(exeDir: string): UpdatePolicy | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(exeDir, POLICY_FILE_NAME), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : BROKEN;
  }
  return parsePolicy(text);
}
