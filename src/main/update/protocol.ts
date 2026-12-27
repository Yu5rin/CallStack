/**
 * 本体（いま動いている版）と、適用する役（ダウンロードした版の exe）の約束。
 *
 * 【後の版で変えないこと】本体と適用する役は別の版になる。次の形を変えると、古い版から更新できなくなる。
 * 足すのはよいが、消したり意味を変えたりしない。
 *
 * - 起動引数: --callstack-apply-v2=<base64url JSON {protocol:2, installDir, workDir, stagingDir, oldPid, from, version, pipe, logFile}>
 * - 本体が名前付きパイプ（Windows は \\.\pipe\callstack-update-<128bit の乱数>、ほかは短い一時パスの unix ソケット）で待つ。
 *   1行に1つの JSON。役→本体 {type:"ready"} か {type:"failed",reason}、本体→役 {type:"go"}、役→本体 {type:"going"}
 * - 起動し直すときの引数: --updated-from=<版>（旧来の引数からは版が分からないので空）、失敗したときは --update-failed
 * - 旧版（2.13.0 以前）の引数: --callstack-apply-update=<base64url JSON {installDir, stagingDir, oldPid, relaunch, logFile, version}>
 *   旧版は合図を待たずに終わる。staging は <親>/.callstack-update-staging
 */
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { Socket } from 'node:net';

export const APPLY_V2_SWITCH = '--callstack-apply-v2';
export const LEGACY_APPLY_SWITCH = '--callstack-apply-update';
export const UPDATED_FROM_SWITCH = '--updated-from';
export const UPDATE_FAILED_SWITCH = '--update-failed';

/** 旧版の適用ログの目印。次の起動時の結果判定（analyzeApplyLog）と、旧版がこれを読む。 */
export const LOG_APPLY_START = 'apply start';
export const LOG_APPLY_SUCCEEDED = 'apply succeeded';
export const LOG_APPLY_FAILED = 'apply FAILED';

export interface ApplyV2Args {
  protocol: 2;
  installDir: string;
  workDir: string;
  stagingDir: string;
  oldPid: number;
  from: string;
  version: string;
  pipe: string;
  logFile: string;
}

export interface LegacyApplyArgs {
  installDir: string;
  stagingDir: string;
  oldPid: number;
  relaunch: boolean;
  logFile: string;
  version: string;
}

export type PipeMessage =
  | { type: 'ready' } | { type: 'failed'; reason: string } | { type: 'go' } | { type: 'going' }
  | { type: 'swapping' } | { type: 'launched' };

const encode = (name: string, value: object): string =>
  `${name}=${Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url')}`;

function decode(argv: readonly string[], name: string): Record<string, unknown> | null {
  const token = argv.find((a) => a.startsWith(`${name}=`));
  if (!token) return null;
  try {
    const o: unknown = JSON.parse(Buffer.from(token.slice(name.length + 1), 'base64url').toString('utf-8'));
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isText = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
const isPid = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export const encodeApplyV2 = (args: ApplyV2Args): string => encode(APPLY_V2_SWITCH, args);
export const encodeApplyArg = (args: LegacyApplyArgs): string => encode(LEGACY_APPLY_SWITCH, args);

export function parseApplyV2(argv: readonly string[]): ApplyV2Args | null {
  const o = decode(argv, APPLY_V2_SWITCH);
  if (!o || o.protocol !== 2 || !isPid(o.oldPid) || typeof o.from !== 'string'
    || !['installDir', 'workDir', 'stagingDir', 'version', 'pipe', 'logFile'].every((k) => isText(o[k]))) return null;
  return o as unknown as ApplyV2Args;
}

export function hasApplyV2(argv: readonly string[]): boolean {
  return argv.some((a) => a.startsWith(`${APPLY_V2_SWITCH}=`));
}

/** 旧版の引数。無い・壊れている場合は null（通常の起動として扱う）。 */
export function parseApplyArg(argv: readonly string[]): LegacyApplyArgs | null {
  const o = decode(argv, LEGACY_APPLY_SWITCH);
  if (!o || !isPid(o.oldPid) || typeof o.relaunch !== 'boolean' || typeof o.version !== 'string'
    || !['installDir', 'stagingDir', 'logFile'].every((k) => isText(o[k]))) return null;
  return o as unknown as LegacyApplyArgs;
}

/** --updated-from が無ければ null、あれば版（空のこともある）。 */
export function parseUpdatedFrom(argv: readonly string[]): string | null {
  const token = argv.find((a) => a === UPDATED_FROM_SWITCH || a.startsWith(`${UPDATED_FROM_SWITCH}=`));
  if (token === undefined) return null;
  return token.slice(UPDATED_FROM_SWITCH.length + 1);
}

export function makePipePath(platform: string = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\callstack-update-${randomBytes(16).toString('hex')}`;
  return path.join(os.tmpdir(), `cs-upd-${randomBytes(12).toString('hex')}.sock`);
}

/** 1行ごとに JSON を読む。読めない行は捨てる。 */
export function onMessages(socket: Socket, handler: (msg: PipeMessage) => void): void {
  let buffer = '';
  socket.setEncoding('utf-8');
  socket.on('data', (chunk: string | Buffer) => {
    buffer += chunk.toString();
    if (buffer.length > 64 * 1024) buffer = '';
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        const msg = JSON.parse(line) as PipeMessage;
        if (msg && typeof msg.type === 'string') handler(msg);
      } catch { /* 読めない行は捨てる */ }
    }
  });
}

export function sendMessage(socket: Socket, msg: PipeMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.writable) {
      reject(new Error('相手との接続が切れています'));
      return;
    }
    socket.write(`${JSON.stringify(msg)}\n`, (err) => (err ? reject(err) : resolve()));
  });
}

export type ApplyLogOutcome = 'none' | 'succeeded' | 'failed' | 'incomplete';

/** update-apply.log から、最後の適用の結果を判定する（開始だけで終わっていれば incomplete）。 */
export function analyzeApplyLog(text: string): { outcome: ApplyLogOutcome; startedAt: string | null; error: string | null } {
  const lines = text.split(/\r?\n/).filter(Boolean);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(` ${LOG_APPLY_START}:`)) { start = i; break; }
  }
  if (start < 0) return { outcome: 'none', startedAt: null, error: null };
  let outcome: ApplyLogOutcome = 'incomplete';
  let error: string | null = null;
  for (const line of lines.slice(start + 1)) {
    if (line.includes(` ${LOG_APPLY_SUCCEEDED}`)) outcome = 'succeeded';
    else if (line.includes(` ${LOG_APPLY_FAILED}:`)) {
      outcome = 'failed';
      error = line.slice(line.indexOf(`${LOG_APPLY_FAILED}:`) + LOG_APPLY_FAILED.length + 1).trim();
    }
  }
  return { outcome, startedAt: lines[start].split(' ')[0] ?? null, error };
}
