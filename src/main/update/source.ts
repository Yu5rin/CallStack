import { formatVersion, type Version } from './version.ts';

/**
 * 更新の確認先。設定の文字列から決める。
 *   空              → GitHub のリリース（既定）
 *   https://…       → latest.json の URL（.json で終わらなければ latest.json を補う）。github.com のリポジトリは GitHub 方式
 *   完全なパス      → フォルダー（latest.json と ZIP を置く）
 *   それ以外（http、file://、相対パス）は断る
 */
export const DEFAULT_OWNER = 'Yu5rin';
export const DEFAULT_REPO = 'CallStack';
export const MANIFEST_FILE_NAME = 'latest.json';

export type UpdateSourceKind = 'github' | 'manifest' | 'folder';
export interface UpdateSource {
  kind: UpdateSourceKind;
  location: string;
}

export const DEFAULT_SOURCE: UpdateSource = {
  kind: 'github',
  location: `https://github.com/${DEFAULT_OWNER}/${DEFAULT_REPO}`,
};

/** 読めない確認先は例外（メッセージはそのまま画面に出せる日本語）。 */
export function parseSource(text: string | null | undefined, platform: string = process.platform): UpdateSource {
  const s = (text ?? '').trim();
  if (!s) return DEFAULT_SOURCE;

  if (s.includes('://')) {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      throw new Error(`更新の確認先の URL を読めません：${s}`);
    }
    if (url.protocol === 'http:') {
      throw new Error('更新の確認先には https の URL を指定してください（http は途中で書き換えられるおそれがあるため使えません）。');
    }
    if (url.protocol !== 'https:') throw new Error(`更新の確認先に使える URL は https だけです：${s}`);
    const seg = url.pathname.split('/').filter(Boolean);
    if (url.hostname.toLowerCase() === 'github.com' && seg.length >= 2) {
      return { kind: 'github', location: `https://github.com/${seg[0]}/${seg[1]}` };
    }
    if (url.pathname.toLowerCase().endsWith('.json')) return { kind: 'manifest', location: url.href };
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${MANIFEST_FILE_NAME}`;
    return { kind: 'manifest', location: url.href };
  }

  const windowsFull = /^\\\\[^\\/]/.test(s) || /^[A-Za-z]:[\\/]/.test(s);
  if (windowsFull || (platform !== 'win32' && s.startsWith('/'))) return { kind: 'folder', location: s };
  throw new Error(`更新の確認先のフォルダーは、ドライブ名から始まるパスか \\\\server\\share の形で指定してください：${s}`);
}

/** 配布物のファイル名（.github/workflows/release.yml と合わせる。旧版もこの形を使う）。 */
export function assetFileName(version: Version | string): string {
  return `CallStack-${typeof version === 'string' ? version : formatVersion(version)}-win-x64.zip`;
}

export function latestPageUrl(source: UpdateSource): string {
  return source.kind === 'github' ? `${source.location}/releases/latest` : source.location;
}
