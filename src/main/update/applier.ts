import path from 'node:path';
import type { Socket } from 'node:net';
import {
  FILE_LIST_NAME, IN_PROGRESS_MARKER_NAME, LEGACY_STAGING_DIR_NAME, WORK_DIR_NAME,
  fullPath, readFileList, type FileList,
} from './fileList.ts';
import { resolveMarker } from './marker.ts';
import { applySwap, commitSwap, rollbackSwap, type SwapOptions } from './swap.ts';
import type { LockHandle } from './lock.ts';
import {
  LOG_APPLY_FAILED, LOG_APPLY_START, LOG_APPLY_SUCCEEDED, UPDATE_FAILED_SWITCH, UPDATED_FROM_SWITCH,
  onMessages, sendMessage, type ApplyV2Args, type LegacyApplyArgs,
} from './protocol.ts';
import { errCode, errText, pathExists, sleepMs, type UpdateFs } from './updateFs.ts';

/**
 * 適用する役。画面を作らず、data・store・単一起動ロックに触れない。
 * どの失敗でも「旧版がもう居なければ、旧版を1回だけ起動し直す」。electron に依存しない。
 */
export interface ApplierDeps {
  fs: UpdateFs;
  /** この役として動いている版（app.getVersion()） */
  appVersion: string;
  exeName: string;
  log: (msg: string) => void;
  /** 理由を知らせる（自動で閉じる小窓） */
  notifyFailure: (message: string) => Promise<void>;
  /** 入れ替え中に利用者が起動した */
  onLaunched: () => void;
  /** 起動できたら解決し、できなければ例外 */
  spawnApp: (exePath: string, args: string[], cwd: string) => Promise<void>;
  isPidAlive: (pid: number) => boolean;
  acquireLock: (installDir: string, onLaunched: () => void) => Promise<LockHandle | null>;
  connect: (pipe: string) => Promise<Socket>;
  sleep?: (ms: number) => Promise<void>;
  goTimeoutMs?: number;
  /** go の前に切れたとき、本体の終了を少し待つ時間（切断は終了より先に届く） */
  goneGraceMs?: number;
  exitTimeoutMs?: number;
  busyTimeoutMs?: number;
  retryTotalMs?: number;
}

export interface ApplierRun {
  /** 終了コードを返す（例外は投げない） */
  run(): Promise<number>;
  /**
   * 想定外の例外（uncaughtException など）。run と同じ失敗の道を1回だけ通す。
   * 戻り値 false は「まだ終わってはいけない」（入れ替えの最中）。
   */
  fail(err: unknown): Promise<boolean>;
}

interface Target {
  installDir: string;
  stagingDir: string;
  oldPid: number;
  from: string;
  to: string;
  /** 起動し直すか（旧版の「終了時の適用」は false） */
  relaunch: boolean;
  legacy: boolean;
}

/** 終了を待つ。終わっていれば true。 */
export async function waitForExit(
  pid: number, isAlive: (pid: number) => boolean, timeoutMs: number, sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<boolean> {
  for (let waited = 0; ; waited += 250) {
    if (!isAlive(pid)) return true;
    if (waited >= timeoutMs) return false;
    await sleep(250);
  }
}

/** 使用中のファイルの相対パス。読み取り専用（EPERM/EACCES）は使用中とせず、書き込みの検査に任せる。 */
async function findBusy(fs: UpdateFs, dir: string, rels: string[]): Promise<string | null> {
  for (const rel of rels) {
    try {
      const handle = await fs.promises.open(fullPath(dir, rel), 'r+');
      await handle.close();
    } catch (err) {
      if (errCode(err) === 'EBUSY' || errCode(err) === 'ETXTBSY') return rel;
    }
  }
  return null;
}

async function checkWritable(fs: UpdateFs, dir: string): Promise<void> {
  const probe = path.join(dir, `.write-test-${process.pid}`);
  try {
    await fs.promises.writeFile(probe, 'ok');
    await fs.promises.unlink(probe);
  } catch (err) {
    throw new Error(`インストール先に書き込めません: ${errText(err)}`);
  }
}

function createRun(t: Target, deps: ApplierDeps, main: (ctx: Ctx) => Promise<number>): ApplierRun {
  const sleep = deps.sleep ?? sleepMs;
  const ctx: Ctx = {
    lock: null, committed: t.legacy, swapping: false, finished: false, ending: null, sleep,
    async acquire() {
      ctx.lock = await deps.acquireLock(t.installDir, deps.onLaunched).catch(() => null);
      return ctx.lock !== null;
    },
    async release() {
      const lock = ctx.lock;
      ctx.lock = null;
      try {
        await lock?.release();
      } catch (err) {
        deps.log(`錠を手放せませんでした: ${errText(err)}`);
      }
    },
    // 小窓・ログ・錠の解放の失敗で起動し直しが飛ばないよう、それぞれ独立に扱う
    failed(reason) {
      // 2回目以降は、進行中の1回目が終わるのを待つだけ（起動し直しの前にプロセスを終えないように）
      if (ctx.finished) return ctx.ending ?? Promise.resolve(1);
      ctx.finished = true;
      ctx.ending = fallBack(reason);
      return ctx.ending;
    },
  };
  async function fallBack(reason: string): Promise<number> {
      try { deps.log(`${LOG_APPLY_FAILED}: ${reason}`); } catch { /* 続ける */ }
      // 本体に終わる約束をさせた後は、終わるのを待ってから起動し直すかを決める
      let alive = true;
      try {
        if (ctx.committed) await waitForExit(t.oldPid, deps.isPidAlive, deps.exitTimeoutMs ?? 120_000, sleep);
        alive = deps.isPidAlive(t.oldPid);
      } catch (err) {
        alive = false;
        deps.log(`本体の状態を調べられません: ${errText(err)}`);
      }
      if (t.relaunch) {
        try { await deps.notifyFailure(reason); } catch (err) { deps.log(`理由を知らせられませんでした: ${errText(err)}`); }
      }
      await ctx.release();
      if (t.relaunch && !alive) {
        try {
          await deps.spawnApp(path.join(t.installDir, deps.exeName), t.legacy ? [] : [UPDATE_FAILED_SWITCH], t.installDir);
          deps.log('元の版を起動しました');
        } catch (err) {
          deps.log(`元の版を起動できませんでした: ${errText(err)}`);
        }
      }
      return 1;
  }
  return {
    async run() {
      try {
        deps.log(`${LOG_APPLY_START}: v${t.to} installDir='${t.installDir}' oldPid=${t.oldPid} relaunch=${t.relaunch} pid=${process.pid}`);
        const code = await main(ctx);
        return ctx.ending ? await ctx.ending : code;
      } catch (err) {
        return ctx.failed(`想定外のエラー: ${errText(err)}`);
      }
    },
    async fail(err) {
      // 入れ替えの最中は、入れ替え自身の後始末（巻き戻し）に任せる
      if (ctx.swapping) {
        deps.log(`入れ替え中の想定外のエラー: ${errText(err)}`);
        return false;
      }
      await ctx.failed(`想定外のエラー: ${errText(err)}`);
      return true;
    },
  };
}

interface Ctx {
  lock: LockHandle | null;
  committed: boolean;
  swapping: boolean;
  finished: boolean;
  /** 失敗の道（起動し直し）の進み具合 */
  ending: Promise<number> | null;
  sleep: (ms: number) => Promise<void>;
  acquire(): Promise<boolean>;
  release(): Promise<void>;
  failed(reason: string): Promise<number>;
}

/** 入れ替える前の確認。一覧・目印・書き込み。 */
async function inspect(t: Target, deps: ApplierDeps): Promise<{ oldList: FileList | null; newList: FileList }> {
  const newList = await readFileList(deps.fs, t.stagingDir, deps.exeName);
  if (newList.version !== deps.appVersion) throw new Error(`一覧の版（${newList.version}）が違います`);
  for (const f of newList.files) {
    const st = await deps.fs.promises.stat(fullPath(t.stagingDir, f.path)).catch(() => null);
    if (!st || st.size !== f.size) throw new Error(`新しい版のファイルが欠けています: ${f.path}`);
  }
  if (t.legacy) {
    // 旧版（2.13.0）は目印の後始末をしないので、ここで済んでいるものは消す（自動更新が失敗し続けないように）
    await resolveMarker({
      fs: deps.fs, installDir: t.installDir, exeName: deps.exeName, log: deps.log, allowEmptyBackup: true,
      versionOk: (version, from, to) => version === from || version === to || version === t.to,
    });
  }
  if (await pathExists(deps.fs, path.join(t.installDir, IN_PROGRESS_MARKER_NAME))) {
    throw new Error('前の更新が途中で止まった目印が残っています');
  }
  let oldList: FileList | null = null;
  try {
    oldList = await readFileList(deps.fs, t.installDir, deps.exeName);
  } catch (err) {
    // 旧版の引数では、一覧の無いインストール先を許す（新しい一覧にあるものだけを入れ替える）
    if (!t.legacy) throw err;
  }
  await checkWritable(deps.fs, t.installDir);
  return { oldList, newList };
}

/** 本体が終わった後の入れ替えと、起動し直し。 */
async function swapAndLaunch(t: Target, deps: ApplierDeps, ctx: Ctx, lists: { oldList: FileList | null; newList: FileList }): Promise<number> {
  if (!(await waitForExit(t.oldPid, deps.isPidAlive, deps.exitTimeoutMs ?? 120_000, ctx.sleep))) {
    ctx.committed = false; // もう一度は待たない。旧版が動いているので起動もしない
    return ctx.failed('CallStack が終了しなかったため、入れ替えませんでした。');
  }
  const rels = [...new Set([...(lists.oldList?.files ?? []), ...lists.newList.files].map((f) => f.path)), FILE_LIST_NAME];
  for (let waited = 0; ; waited += 1000) {
    const busy = await findBusy(deps.fs, t.installDir, rels);
    if (!busy) break;
    if (waited >= (deps.busyTimeoutMs ?? 30_000)) return ctx.failed(`ほかのプログラムが使用中です: ${busy}`);
    await ctx.sleep(1000);
  }

  const options: SwapOptions = {
    fs: deps.fs, installDir: t.installDir, newDir: t.stagingDir, oldList: lists.oldList, newList: lists.newList,
    exeName: deps.exeName, from: t.from, to: t.to, log: deps.log, sleep: deps.sleep, retryTotalMs: deps.retryTotalMs,
  };
  // 想定外の例外で既に失敗の道を通っていたら（元の版を起動した後など）、入れ替えない
  if (ctx.finished) return 1;
  ctx.swapping = true;
  const result = await applySwap(options);
  if (!result.ok) {
    ctx.swapping = false;
    return ctx.failed(result.restored
      ? `入れ替えに失敗したため、元に戻しました。${result.error}`
      : `入れ替えに失敗し、元に戻しきれませんでした。${result.backupDir} の中の説明に従って直してください。${result.error}`);
  }
  await commitSwap(options, result.state);
  ctx.swapping = false;
  deps.log(`${LOG_APPLY_SUCCEEDED}: v${t.to}`);
  await ctx.release();
  if (!t.relaunch) {
    ctx.finished = true;
    return 0;
  }
  const exe = path.join(t.installDir, deps.exeName);
  try {
    await deps.spawnApp(exe, [`${UPDATED_FROM_SWITCH}=${t.from}`], t.installDir);
    ctx.finished = true;
    return 0;
  } catch (err) {
    ctx.swapping = true;
    await ctx.acquire();
    const back = await rollbackSwap(options, result.state);
    ctx.swapping = false;
    return ctx.failed(back.restored
      ? `新しい版を起動できなかったため、元に戻しました。${errText(err)}`
      : `新しい版を起動できず、元に戻しきれませんでした。${result.state.backupDir} の中の説明に従って直してください。${errText(err)}`);
  }
}

/** 本体との合図（protocol.ts）を使う適用。 */
export function createApplierV2(args: ApplyV2Args, deps: ApplierDeps): ApplierRun {
  const t: Target = {
    installDir: args.installDir, stagingDir: args.stagingDir, oldPid: args.oldPid,
    from: args.from, to: args.version, relaunch: true, legacy: false,
  };
  return createRun(t, deps, async (ctx) => {
    let problem: string | null = null;
    const work = path.join(args.installDir, WORK_DIR_NAME);
    if (path.resolve(args.workDir) !== path.resolve(work) || path.resolve(args.stagingDir) !== path.resolve(work, 'new')) {
      problem = '引数の場所が正しくありません';
    } else if (deps.appVersion !== args.version) {
      problem = `版が違います（${deps.appVersion} と ${args.version}）`;
    } else if (!(await ctx.acquire())) {
      problem = 'ほかの更新が進行中です';
    }

    let socket: Socket;
    try {
      socket = await deps.connect(args.pipe);
    } catch (err) {
      return ctx.failed(problem ?? `CallStack と合図できません: ${errText(err)}`);
    }
    socket.on('error', () => {});

    let lists: { oldList: FileList | null; newList: FileList } | null = null;
    if (!problem) {
      try { lists = await inspect(t, deps); } catch (err) { problem = errText(err); }
    }

    // ready を送る前に受け口を作る（go や切断を取りこぼさないように）
    const go = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), deps.goTimeoutMs ?? 120_000);
      const done = (v: boolean): void => { clearTimeout(timer); resolve(v); };
      onMessages(socket, (msg) => { if (msg.type === 'go') done(true); });
      socket.once('close', () => done(false));
    });

    // go の前に終わるときは何も変えない。本体が居れば理由は本体が出し、居なければ旧版を起動し直す
    const stop = async (reason: string): Promise<number> => {
      socket.destroy();
      if (!(await waitForExit(args.oldPid, deps.isPidAlive, deps.goneGraceMs ?? 3000, ctx.sleep))) {
        ctx.finished = true;
        deps.log(`${LOG_APPLY_FAILED}: ${reason}`);
        await ctx.release();
        return 1;
      }
      return ctx.failed(reason);
    };

    if (problem || !lists) {
      const reason = problem ?? '確認できませんでした';
      await sendMessage(socket, { type: 'failed', reason }).catch(() => {});
      socket.end();
      // 本体が理由を受け取る前に切らないよう、少し待つ
      await ctx.sleep(200);
      return stop(reason);
    }
    try {
      await sendMessage(socket, { type: 'ready' });
      if (!(await go)) return await stop('CallStack からの開始の合図がありませんでした');
      await sendMessage(socket, { type: 'going' });
    } catch (err) {
      return stop(`合図に失敗しました: ${errText(err)}`);
    }
    ctx.committed = true;
    socket.end();
    return swapAndLaunch(t, deps, ctx, lists);
  });
}

/** 旧版（2.13.0 以前）の引数での適用。合図は無く、旧版はすぐ終わる。 */
export function createLegacyApplier(args: LegacyApplyArgs, deps: ApplierDeps): ApplierRun {
  const t: Target = {
    installDir: args.installDir, stagingDir: args.stagingDir, oldPid: args.oldPid,
    from: '', to: args.version, relaunch: args.relaunch, legacy: true,
  };
  return createRun(t, deps, async (ctx) => {
    if (!(await ctx.acquire())) return ctx.failed('ほかの更新が進行中です');
    if (path.basename(args.stagingDir) !== LEGACY_STAGING_DIR_NAME
      || path.resolve(path.dirname(args.stagingDir)) !== path.resolve(path.dirname(args.installDir))) {
      return ctx.failed('引数の場所が正しくありません');
    }
    if (!(await waitForExit(t.oldPid, deps.isPidAlive, deps.exitTimeoutMs ?? 120_000, ctx.sleep))) {
      ctx.committed = false;
      return ctx.failed('CallStack が終了しなかったため、入れ替えませんでした。');
    }
    let lists: { oldList: FileList | null; newList: FileList };
    try {
      lists = await inspect(t, deps);
    } catch (err) {
      return ctx.failed(errText(err));
    }
    return swapAndLaunch(t, deps, ctx, lists);
  });
}
