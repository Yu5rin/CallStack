import { app, net, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import path from 'node:path';
// 配布物には resources/app.asar が含まれる。electron の node:fs はアーカイブ扱いにするため original-fs を使う
import originalFs from 'original-fs';
import { extractZip } from '../zipExtract';
import { notify } from '../notifications';
import { checkLatest, type CheckDeps, type CheckOutcome } from './check';
import { cannotInstallReason, type InstallEnv } from './installable';
import { carryOver, cleanupAfterUpdate } from './cleanup';
import { loadPolicy, POLICY_FILE_NAME, type UpdatePolicy } from './policy';
import { assetFileName, latestPageUrl, parseSource, DEFAULT_SOURCE, type UpdateSource } from './source';
import { copyWithStall, stagePackage, MAX_DOWNLOAD_BYTES, STALL_MS, type Progress } from './stage';
import { startHandoff, type Handoff } from './handoff';
import { encodeApplyV2, makePipePath, analyzeApplyLog } from './protocol';
import { WORK_DIR_NAME } from './fileList';
import { appendUpdateLog } from './updateLog';
import type { UpdateFs } from './updateFs';
import type { Release } from './feed';
import type { AppEvent, UpdateCheckResult, UpdateNotice, UpdateStatusInfo } from '../../shared/types';

const fs = originalFs as unknown as UpdateFs;

export interface UpdaterDeps {
  settings: () => { checkUpdatesOnStartup: boolean; updateSource?: string };
  /** 更新を始められない理由（記録中など） */
  gate: () => string | null;
  broadcast: (event: AppEvent) => void;
  flush: () => Promise<void>;
  /** 画面の「保存しない」の破棄。画面が終えたら解決する */
  discardEdits: () => Promise<void>;
  /** 更新のために終了する */
  quit: () => void;
}

export function createUpdater(deps: UpdaterDeps) {
  const installDir = path.dirname(process.execPath);
  const exeName = path.basename(process.execPath);
  const e2e = app.isPackaged && process.platform !== 'win32' && process.env.CALLSTACK_UPDATE_E2E === '1';
  const logFile = (): string => path.join(app.getPath('userData'), 'logs', 'update.log');
  const log = (msg: string): void => appendUpdateLog(logFile(), msg);

  /** 最後の確認でわかった版。install は画面から URL を受け取らない */
  let lastRelease: Release | null = null;
  let lastPageUrl: string | null = null;
  let checking: Promise<UpdateCheckResult> | null = null;
  let busy = false;
  /** ready を受けてから終了まで。この間は録音などを始めさせない */
  let committing = false;
  let exiting = false;
  let editVersion = 0;
  let cleanupDone: Promise<void> = Promise.resolve();
  const notices: UpdateNotice[] = [];

  /** 画面がまだ開いていないこともあるので、溜めておき、画面が取りに来る */
  const addNotice = (notice: UpdateNotice): void => {
    notices.push(notice);
    deps.broadcast({ type: 'update:notice' });
  };

  /** 管理者の設定は毎回読む。利用者の確認先より優先する */
  function config(): { policy: UpdatePolicy | null; source: UpdateSource; error: string | null } {
    const policy = loadPolicy(installDir);
    try {
      return { policy, source: parseSource(policy?.source ?? deps.settings().updateSource), error: null };
    } catch (err) {
      return { policy, source: DEFAULT_SOURCE, error: (err as Error).message };
    }
  }
  const managed = (policy: UpdatePolicy | null): boolean => !!policy && (policy.source !== null || policy.disabled);
  const checkOnStartup = (): boolean => {
    const policy = loadPolicy(installDir);
    if (policy?.disabled) return false;
    return policy?.checkOnStartup ?? deps.settings().checkUpdatesOnStartup;
  };
  const disabledReason = (policy: UpdatePolicy): string => (policy.broken
    ? `管理者の設定（${POLICY_FILE_NAME}）を読めないため、更新を止めています。`
    : `管理者の設定（${POLICY_FILE_NAME}）で更新が止められています。`);

  function installEnv(): InstallEnv {
    return {
      fs, isPackaged: app.isPackaged, platform: process.platform, e2e, installDir,
      portableDir: process.env.PORTABLE_EXECUTABLE_DIR || null, appVersion: app.getVersion(), exeName,
    };
  }

  let networkLogged = false;
  async function logNetworkOnce(url: string): Promise<void> {
    if (networkLogged || !url.startsWith('https:')) return;
    networkLogged = true;
    try {
      const proxy = (await session.defaultSession.resolveProxy(url)).split(';')[0]?.trim() ?? '';
      log(!proxy || proxy.toUpperCase() === 'DIRECT' ? '通信: プロキシを経由しない' : `通信: プロキシを経由する（${proxy}）`);
    } catch (err) {
      log(`通信: 経路を調べられません: ${(err as Error).message}`);
    }
  }

  /**
   * システムのプロキシに従う。認証つきのプロキシ（NTLM/Kerberos）には Chromium がサインイン中の資格情報で
   * 応答する想定だが、実機の社内ネットワークでは未確認。転送先が https 以外なら止める。
   */
  function request(url: string): Electron.ClientRequest {
    if (!url.startsWith('https://')) throw new Error('https 以外の URL は使えません。');
    const req = net.request({ url, redirect: 'manual', credentials: 'include' });
    req.setHeader('Cache-Control', 'no-cache');
    req.setHeader('User-Agent', `CallStack/${app.getVersion()}`);
    req.on('redirect', (_status, _method, to) => {
      if (to.startsWith('https://')) req.followRedirect();
      else {
        log(`転送先が https ではないため中止: ${new URL(to).host}`);
        req.abort();
      }
    });
    return req;
  }

  const getText: CheckDeps['get'] = async (url, signal) => {
    await logNetworkOnce(url);
    return new Promise((resolve, reject) => {
      const req = request(url);
      const stop = (): void => req.abort();
      signal.addEventListener('abort', stop);
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 4 * 1024 * 1024) req.abort();
          else chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf-8') }));
        res.on('error', (e: Error) => reject(e));
        res.on('aborted', () => reject(new Error('応答が途中で途切れました')));
      });
      req.on('error', reject);
      req.on('abort', () => reject(new Error('通信を中止しました')));
      req.end();
    });
  };

  /** 60秒データが来なければ打ち切る。全体の時間の上限は置かない */
  function download(url: string, dest: string, onProgress: Progress): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = request(url);
      let out: NodeJS.WritableStream | null = null;
      let received = 0;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        (out as { destroy?: () => void } | null)?.destroy?.();
        req.abort();
        reject(err);
      };
      const touch = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new Error('時間内にデータが届きませんでした')), STALL_MS);
      };
      touch();
      req.on('response', (res) => {
        const type = String(res.headers['content-type'] ?? '');
        if (res.statusCode !== 200 || /text\/html/i.test(type)) {
          fail(new Error(res.statusCode !== 200
            ? `配布物を取得できません（HTTP ${res.statusCode}）`
            : '配布物ではなく Web ページが返りました。社内のプロキシなどで差し替えられている可能性があります'));
          return;
        }
        const length = Number(res.headers['content-length']);
        const total = Number.isFinite(length) && length > 0 ? length : null;
        const stream = originalFs.createWriteStream(dest);
        out = stream;
        stream.on('error', fail);
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          received += chunk.length;
          if (received > MAX_DOWNLOAD_BYTES) {
            fail(new Error('配布物が大きすぎるため中止しました'));
            return;
          }
          touch();
          onProgress(received, total);
          stream.write(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (total !== null && received !== total) {
            fail(new Error('ダウンロードが途中で途切れました'));
            return;
          }
          settled = true;
          clearTimeout(timer);
          stream.end(() => resolve());
        });
        res.on('aborted', () => fail(new Error('ダウンロードが途中で途切れました')));
        res.on('error', (e: Error) => fail(e));
      });
      req.on('error', fail);
      req.on('abort', () => fail(new Error('通信を中止しました')));
      req.end();
    });
  }

  async function runCheck(): Promise<UpdateCheckResult> {
    const current = app.getVersion();
    const { policy, source, error } = config();
    const base: UpdateCheckResult = {
      status: 'error', current, latest: null, notes: null, canInstall: false, reason: null,
      pageUrl: null, source: source.location, managedByAdmin: managed(policy),
    };
    const done = (r: Partial<UpdateCheckResult>, release: Release | null): UpdateCheckResult => {
      lastRelease = release;
      const result = { ...base, ...r };
      lastPageUrl = result.pageUrl;
      return result;
    };
    if (policy?.disabled) return done({ status: 'disabled', reason: disabledReason(policy) }, null);
    if (error) return done({ reason: error }, null);
    const outcome: CheckOutcome = await checkLatest(source, current, {
      get: getText, log, readText: (file) => originalFs.promises.readFile(file, 'utf-8'),
    });
    switch (outcome.status) {
      case 'error':
        return done({ reason: outcome.message, pageUrl: outcome.pageUrl }, null);
      case 'upToDate':
        return done({ status: 'upToDate', latest: outcome.latest, pageUrl: outcome.pageUrl }, null);
      case 'preparing':
        return done({
          status: 'preparing', latest: outcome.latest, pageUrl: outcome.pageUrl,
          reason: `新しい版 ${outcome.latest} の配布物を準備しているところです。しばらくしてからもう一度確認してください`,
        }, null);
      case 'available': {
        const reason = await cannotInstallReason(installEnv());
        const r = outcome.release;
        return done({
          status: 'available', latest: r.version, notes: r.notes, canInstall: reason === null, reason, pageUrl: r.pageUrl,
        }, r);
      }
    }
  }

  /** 確認の重なりはまとめる。入れ替えの途中では、確認中の版を差し替えない */
  function check(): Promise<UpdateCheckResult> {
    checking ??= runCheck().finally(() => { checking = null; });
    return checking;
  }

  /** 起動時と24時間ごとの確認。見つかったときだけ画面の帯へ知らせる。失敗はログだけ */
  async function quietCheck(): Promise<void> {
    if (!checkOnStartup() || busy) return;
    const result = await check().catch((err) => {
      log(`確認に失敗: ${(err as Error).message}`);
      return null;
    });
    if (result?.status === 'available') deps.broadcast({ type: 'update:available', result });
  }

  async function install(startEditVersion: number, discard: boolean): Promise<void> {
    if (busy) throw new Error('更新はもう始まっています。');
    busy = true;
    let handoff: Handoff | null = null;
    const work = path.join(installDir, WORK_DIR_NAME);
    let createdWork = false;
    const ensure = (): void => {
      const reason = deps.gate();
      if (reason) throw new Error(reason);
      const policy = loadPolicy(installDir);
      if (policy?.disabled) throw new Error(disabledReason(policy));
      if (editVersion !== startEditVersion) throw new Error('更新中に編集が変わったため中止しました');
    };
    try {
      editVersion = startEditVersion;
      await cleanupDone;
      ensure();
      const release = lastRelease;
      if (!release) throw new Error('新しい版の情報がありません。もう一度確認してください。');
      const cannot = await cannotInstallReason(installEnv());
      if (cannot) throw new Error(cannot);

      log(`更新を開始: ${app.getVersion()} → ${release.version}（${release.downloadUrl}）`);
      await originalFs.promises.rm(work, { recursive: true, force: true });
      await originalFs.promises.mkdir(work, { recursive: true });
      createdWork = true;
      const zip = path.join(work, assetFileName(release.version));
      const newDir = path.join(work, 'new');

      let lastSent = 0;
      const onProgress: Progress = (received, total) => {
        if (Date.now() - lastSent < 200 && received !== total) return;
        lastSent = Date.now();
        deps.broadcast({ type: 'update:progress', received, total });
      };
      if (release.downloadUrl.startsWith('https://')) await download(release.downloadUrl, zip, onProgress);
      else await copyWithStall(fs, release.downloadUrl, zip, { onProgress });

      await stagePackage({
        fs, zipPath: zip, newDir, sha256: release.sha256, version: release.version, exeName,
        extract: (z, dest) => extractZip(z, dest, originalFs),
      });
      ensure();

      const pipe = makePipePath();
      const arg = encodeApplyV2({
        protocol: 2, installDir, workDir: work, stagingDir: newDir, oldPid: process.pid,
        from: app.getVersion(), version: release.version, pipe, logFile: logFile(),
      });
      handoff = await startHandoff({
        pipePath: pipe,
        spawn: () => spawn(path.join(newDir, exeName), [arg], {
          detached: true, stdio: 'ignore', windowsHide: true, cwd: newDir,
        }),
      });
      committing = true;
      ensure();
      await deps.flush();
      await handoff.go();
      exiting = true;
      // 「保存しない」の破棄は、入れ替えが決まってから（それまでに失敗したら編集を続けられるように）。
      // 画面の自動保存は終了まで止まったまま。破棄できなくても終了は続ける
      if (discard) {
        await deps.discardEdits().catch((err) => log(`編集の破棄を確かめられません: ${(err as Error).message}`));
      }
      log('適用する役に引き継いで終了する');
      // 画面へ応答を返してから終了する
      setTimeout(() => deps.quit(), 100);
    } catch (err) {
      handoff?.abort();
      log(`更新できませんでした: ${(err as Error).message}`);
      if (createdWork) await originalFs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      busy = false;
      if (!exiting) committing = false;
    }
  }

  /** 前回の適用（旧版の引数）の失敗を、一度だけ知らせる */
  async function reportLastApplyResult(): Promise<void> {
    const dir = path.dirname(logFile());
    const text = await originalFs.promises.readFile(path.join(dir, 'update-apply.log'), 'utf-8').catch(() => null);
    if (text === null) return;
    const summary = analyzeApplyLog(text.slice(-64 * 1024));
    if (summary.outcome !== 'failed' && summary.outcome !== 'incomplete') return;
    log(`前回の更新の適用は完了しませんでした（${summary.outcome}）: ${summary.error ?? ''}`);
    const notified = path.join(dir, 'update-apply.notified');
    const already = await originalFs.promises.readFile(notified, 'utf-8').catch(() => '');
    if (summary.startedAt && already.trim() === summary.startedAt) return;
    notify('更新を適用できませんでした', '更新を適用できませんでした。詳しくはログフォルダの update-apply.log をご覧ください。');
    await originalFs.promises.writeFile(notified, summary.startedAt ?? '', 'utf-8').catch(() => {});
  }

  function cleanup(): Promise<void> {
    if (!app.isPackaged || (process.platform !== 'win32' && !e2e)) return Promise.resolve();
    cleanupDone = (async () => {
      await reportLastApplyResult();
      const broken = await cleanupAfterUpdate({
        fs, installDir, execPath: process.execPath, resourcesPath: process.resourcesPath,
        appVersion: app.getVersion(), exeName, log,
      });
      if (broken) {
        addNotice({ kind: 'error', message: broken });
        const { dialog } = await import('electron');
        void dialog.showMessageBox({ type: 'error', title: 'CallStack', message: broken, buttons: ['OK'] });
      }
    })().catch((err) => log(`後始末に失敗: ${(err as Error).message}`));
    return cleanupDone;
  }

  /** 旧方式の <インストール先>.old に残った、手で置いた whisper.cpp を引き継ぐ（文字起こしの再開より前に） */
  async function carryOverOld(): Promise<void> {
    if (!app.isPackaged || process.platform !== 'win32') return;
    const oldDir = `${installDir}.old`;
    if (!(await originalFs.promises.access(oldDir).then(() => true, () => false))) return;
    await carryOver({
      fs, installDir, execPath: process.execPath, resourcesPath: process.resourcesPath,
      appVersion: app.getVersion(), exeName, log,
    }, oldDir).catch((err) => log(`引き継ぎに失敗: ${(err as Error).message}`));
  }

  return {
    check, quietCheck, install, cleanup, carryOverOld, addNotice, log,
    isTestRun: e2e,
    isBusy: (): boolean => busy || exiting,
    isCommitting: (): boolean => committing || exiting,
    isExiting: (): boolean => exiting,
    setEditVersion(v: number): void { editVersion = v; },
    notices: (): UpdateNotice[] => notices.splice(0),
    status(): UpdateStatusInfo {
      const { policy, source } = config();
      return {
        current: app.getVersion(),
        source: policy?.source ?? (source.kind === 'github' && !deps.settings().updateSource ? '' : source.location),
        sourceManaged: policy?.source != null,
        startupManaged: policy?.checkOnStartup != null,
        disabled: policy?.disabled ? disabledReason(policy) : null,
        managedByAdmin: managed(policy) || policy?.checkOnStartup != null,
        checkOnStartup: checkOnStartup(),
        logDir: path.dirname(logFile()),
      };
    },
    /** 開くのは、メインが持つ最後の確認結果の場所だけ */
    async openPage(): Promise<void> {
      const target = lastPageUrl ?? latestPageUrl(config().source);
      if (target.startsWith('https://')) await shell.openExternal(target);
      else {
        const error = await shell.openPath(target);
        if (error) throw new Error(`配布元を開けません: ${error}`);
      }
    },
  };
}

export type Updater = ReturnType<typeof createUpdater>;
