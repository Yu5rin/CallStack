import path from 'node:path';
import { assetFileName, MANIFEST_FILE_NAME, type UpdateSource } from './source.ts';
import { compareVersions, formatVersion, parseVersion, type Version } from './version.ts';

/** 確認の結果わかった、最新版の情報。 */
export interface Release {
  /** 1.2.3 */
  version: string;
  tag: string;
  /** https の URL か、フォルダーの中のファイルのフルパス。 */
  downloadUrl: string;
  /** 照合値（小文字16進64桁）。GitHub は別ファイルから取るまで null。 */
  sha256: string | null;
  checksumUrl: string | null;
  notes: string | null;
  /** 利用者に案内するページやフォルダー。 */
  pageUrl: string;
}

const NOT_ATOM = '確認先から返ってきた内容が Atom フィードではありません（社内の認証ページなどが返っている可能性があります）。';

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (all, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e];
  });
}

/**
 * Atom フィードから、版として読めるタグのうち最大のものを返す（並び順には頼らない）。
 * 正式版が1つも無ければ null。Atom でないもの（認証ページ、途中で切れた応答、XHTML）は例外にする
 * （「最新の版です」と取り違えないため）。XML のライブラリは足さず、ルート要素と閉じタグを確かめる。
 */
export function latestFromAtom(xml: string): { tag: string; version: Version } | null {
  const body = xml.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '').trim();
  const root = /^(?:<\?[\s\S]*?\?>\s*)*<feed(\s[^>]*)?>/.exec(body);
  const ns = root && /\sxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2005\/Atom\1/.test(root[1] ?? '');
  if (!root || !ns || !body.endsWith('</feed>')) throw new Error(NOT_ATOM);

  let best: { tag: string; version: Version } | null = null;
  const link = /<link\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = link.exec(body); m; m = link.exec(body)) {
    const found = /\/releases\/tag\/([^/?#]+)/.exec(decodeEntities(m[1] ?? m[2] ?? ''));
    if (!found) continue;
    let tag = found[1];
    try { tag = decodeURIComponent(tag); } catch { /* そのまま使う */ }
    const version = parseVersion(tag);
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { tag, version };
  }
  return best;
}

/** .sha256 の中身から照合値を取り出す（「値」だけでも「値  ファイル名」でもよい）。 */
export function parseChecksum(text: string, expectedName?: string): string | null {
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^\uFEFF/, '').trim();
    const m = /^([0-9a-fA-F]{64})(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const name = (m[2] ?? '').replace(/^\*+/, '').trim();
    if (!expectedName || !name || name.toLowerCase() === expectedName.toLowerCase()) return m[1].toLowerCase();
  }
  return null;
}

/** GitHub の最新版の情報。配布物と照合値の URL は API に聞かずに規則で作る。 */
export function forGitHub(source: UpdateSource, tag: string, version: Version): Release {
  const v = formatVersion(version);
  const url = `${source.location}/releases/download/${encodeURIComponent(tag)}/${assetFileName(v)}`;
  return {
    version: v, tag, downloadUrl: url, sha256: null, checksumUrl: `${url}.sha256`, notes: null,
    pageUrl: `${source.location}/releases/tag/${encodeURIComponent(tag)}`,
  };
}

/**
 * latest.json を読む。{ "version", "file", "sha256", "notes" }。
 * file は latest.json と同じ場所のファイル名だけ（確認先を書き換えられても、よそを指せないように）。
 */
export function forManifest(source: UpdateSource, json: string): Release {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(json.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    o = parsed as Record<string, unknown>;
  } catch {
    throw new Error(`${MANIFEST_FILE_NAME} を読めません（JSON のオブジェクトではありません。社内の認証ページなどが返っている可能性があります）。`);
  }
  const str = (k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string) : null);
  const version = parseVersion(str('version'));
  if (!version) throw new Error(`${MANIFEST_FILE_NAME} の version を版として読めません。`);
  const file = str('file') ?? assetFileName(version);
  if (!file || /[\\/:]/.test(file) || file.includes('..')) {
    throw new Error(`${MANIFEST_FILE_NAME} の file には、同じ場所にあるファイルの名前だけを書いてください。`);
  }
  const sha256 = str('sha256')?.trim().toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`${MANIFEST_FILE_NAME} に正しい sha256（64桁の16進）がありません。`);

  let downloadUrl: string;
  let pageUrl: string;
  if (source.kind === 'folder') {
    const api = source.location.startsWith('/') ? path.posix : path.win32;
    downloadUrl = api.join(source.location, file);
    pageUrl = source.location;
  } else {
    const base = new URL(source.location);
    downloadUrl = new URL(encodeURIComponent(file), base).href;
    pageUrl = new URL('.', base).href;
  }
  return { version: formatVersion(version), tag: str('version')!, downloadUrl, sha256, checksumUrl: null, notes: str('notes'), pageUrl };
}
