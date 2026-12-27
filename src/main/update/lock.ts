import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { onMessages, sendMessage } from './protocol.ts';

/**
 * 入れ替え中の錠。適用する役が持っている間に起動した CallStack は、知らせて終わる（exe を掴まないため）。
 * 名前付きパイプはプロセスが死ねば自動で消える。Linux は unix ソケット（残骸は、つながらなければ消す）。
 */
export interface LockHandle {
  release(): Promise<void>;
}

export function lockPath(installDir: string, platform: string = process.platform): string {
  const resolved = path.resolve(installDir);
  const normalized = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  return platform === 'win32' ? `\\\\.\\pipe\\callstack-swap-${hash}` : path.join(os.tmpdir(), `cs-swap-${hash}.sock`);
}

/** 取れなければ null。 */
export async function acquireLock(installDir: string, onLaunched: () => void = () => {}): Promise<LockHandle | null> {
  const address = lockPath(installDir);
  const sockets = new Set<net.Socket>();
  const listen = (): Promise<net.Server | null> => new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      onMessages(socket, (msg) => { if (msg.type === 'launched') onLaunched(); });
      void sendMessage(socket, { type: 'swapping' }).catch(() => {});
    });
    server.once('error', () => resolve(null));
    server.listen(address, () => {
      server.on('error', () => {});
      resolve(server);
    });
  });

  // 名前付きパイプは、環境によって同じ名前を二重に待てることがある。先に、持ち主が居ないかを確かめる
  if (await connects(address, 500)) return null;
  let server = await listen();
  if (!server && process.platform !== 'win32') {
    try { unlinkSync(address); } catch { /* 無ければそのまま */ }
    server = await listen();
  }
  if (!server) return null;
  const held = server;
  return {
    release: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      held.close(() => resolve());
    }),
  };
}

function connects(address: string, timeoutMs: number, onConnect?: (socket: net.Socket) => Promise<void>): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const socket = net.connect(address);
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on('error', () => finish(false));
    socket.once('connect', () => {
      void (onConnect?.(socket) ?? Promise.resolve()).catch(() => {}).then(() => finish(true));
    });
  });
}

/** 入れ替え中なら、起動したことを知らせて true（呼び出し元はすぐ終わる）。最大 timeoutMs だけ待つ。 */
export function probeSwapLock(installDir: string, timeoutMs = 500): Promise<boolean> {
  return connects(lockPath(installDir), timeoutMs, (socket) => sendMessage(socket, { type: 'launched' }));
}
