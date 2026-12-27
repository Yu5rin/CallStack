import path from 'node:path';
import { forGitHub, forManifest, latestFromAtom, parseChecksum, type Release } from './feed.ts';
import { assetFileName, latestPageUrl, MANIFEST_FILE_NAME, type UpdateSource } from './source.ts';
import { compareVersions, parseVersion } from './version.ts';
import { errCode, errText } from './updateFs.ts';

/** 更新の確認（通信とファイル読みは注入する）。 */
export interface CheckDeps {
  get: (url: string, signal: AbortSignal) => Promise<{ status: number; body: string }>;
  readText: (file: string) => Promise<string>;
  log: (msg: string) => void;
  timeoutMs?: number;
}

export type CheckOutcome =
  | { status: 'upToDate'; latest: string | null; pageUrl: string }
  | { status: 'available'; release: Release }
  | { status: 'preparing'; latest: string; pageUrl: string }
  | { status: 'error'; message: string; pageUrl: string };

class HttpError extends Error {
  code: number;
  constructor(code: number) {
    super(`HTTP ${code}`);
    this.code = code;
  }
}

export function describeError(err: unknown, source: UpdateSource): string {
  if (err instanceof HttpError) {
    if (err.code === 407) return 'プロキシの認証に失敗しました。社内のプロキシの設定を確認するか、管理者に共有フォルダーからの更新を相談してください。';
    if (err.code === 404) return '確認先が見つかりません（404）。設定の「確認先」を確認してください。';
    if (err.code === 403 || err.code === 429) return '確認先へのアクセスが拒否されました。時間をおいて試してください。';
    return `確認先がエラーを返しました（HTTP ${err.code}）。`;
  }
  const message = errText(err);
  if (message === 'timeout') return '確認先から時間内に応答がありません。ネットワークやプロキシの設定を確認してください。';
  if (source.kind === 'folder' && errCode(err)) return `確認先のフォルダーを読めません：${message}`;
  if (/net::ERR_/.test(message)) return `確認先に接続できません。ネットワークやプロキシの設定を確認してください。（${message}）`;
  return message;
}

async function run(source: UpdateSource, current: string, deps: CheckDeps, signal: AbortSignal): Promise<CheckOutcome> {
  const get = async (url: string): Promise<string> => {
    const res = await deps.get(url, signal);
    if (res.status !== 200) throw new HttpError(res.status);
    return res.body;
  };

  let release: Release | null = null;
  if (source.kind === 'github') {
    const found = latestFromAtom(await get(`${source.location}/releases.atom`));
    if (found) release = forGitHub(source, found.tag, found.version);
  } else if (source.kind === 'manifest') {
    release = forManifest(source, await get(source.location));
  } else {
    const api = source.location.startsWith('/') ? path.posix : path.win32;
    release = forManifest(source, await deps.readText(api.join(source.location, MANIFEST_FILE_NAME)));
  }

  const now = parseVersion(current);
  const latest = release && parseVersion(release.version);
  if (!now) throw new Error(`いまの版を読み取れません（${current}）`);
  if (!release || !latest || compareVersions(latest, now) <= 0) {
    return { status: 'upToDate', latest: release?.version ?? null, pageUrl: release?.pageUrl ?? latestPageUrl(source) };
  }

  if (release.sha256 === null && release.checksumUrl) {
    // GitHub は、配布物を添付し終える前でもフィードに載る。照合値が取れるまでは入れ替えられない
    const res = await deps.get(release.checksumUrl, signal);
    const sha256 = res.status === 200 ? parseChecksum(res.body, assetFileName(release.version)) : null;
    if (!sha256) {
      deps.log(`確認: ${release.version} の照合値がまだありません（HTTP ${res.status}）: ${release.checksumUrl}`);
      return { status: 'preparing', latest: release.version, pageUrl: release.pageUrl };
    }
    release = { ...release, sha256 };
  }
  return { status: 'available', release };
}

/** 全体で 30 秒。戻らないファイル操作は、待つのをやめる。例外は投げない。 */
export async function checkLatest(source: UpdateSource, current: string, deps: CheckDeps): Promise<CheckOutcome> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('timeout'));
    }, deps.timeoutMs ?? 30_000);
  });
  try {
    const outcome = await Promise.race([run(source, current, deps, abort.signal), timeout]);
    deps.log(`確認: ${outcome.status}（現在 ${current}、確認先 ${source.location}）`);
    return outcome;
  } catch (err) {
    deps.log(`確認に失敗: ${errText(err)}（確認先 ${source.location}）`);
    return { status: 'error', message: describeError(err, source), pageUrl: latestPageUrl(source) };
  } finally {
    clearTimeout(timer);
  }
}
