import net from 'node:net';
import { onMessages, sendMessage, type PipeMessage } from './protocol.ts';

/**
 * 本体の側の合図。適用する役を起動し、ready を待つ。go を送り、going を受けて初めて本体は終わってよい。
 * どの失敗でも、パイプを閉じ、自分が起動した子だけを止めて例外にする（本体はそのまま動き続ける）。
 */
export interface ChildLike {
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  kill(): unknown;
  unref?(): void;
}

export interface Handoff {
  /** go を送り、going を待つ。 */
  go(): Promise<void>;
  abort(): void;
}

export async function startHandoff(options: {
  pipePath: string;
  spawn: () => ChildLike;
  readyTimeoutMs?: number;
  goingTimeoutMs?: number;
}): Promise<Handoff> {
  let child: ChildLike | null = null;
  let socket: net.Socket | null = null;
  let failure: Error | null = null;
  let waiter: { type: 'ready' | 'going'; resolve: () => void; reject: (e: Error) => void } | null = null;

  const server = net.createServer((s) => {
    if (socket) {
      s.destroy();
      return;
    }
    socket = s;
    s.on('error', () => {});
    s.on('close', () => fail(new Error('更新用のプログラムとの接続が切れました')));
    onMessages(s, (msg: PipeMessage) => {
      if (msg.type === 'failed') fail(new Error(String(msg.reason)));
      else if (waiter && msg.type === waiter.type) {
        const w = waiter;
        waiter = null;
        w.resolve();
      }
    });
  });

  function fail(err: Error): void {
    failure ??= err;
    const w = waiter;
    waiter = null;
    w?.reject(failure);
  }
  function abort(): void {
    fail(new Error('更新を中止しました'));
    socket?.destroy();
    server.close();
    try { child?.kill(); } catch { /* 終わっている */ }
  }
  const expect = (type: 'ready' | 'going', timeoutMs: number, send?: () => Promise<void>): Promise<void> =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const timer = setTimeout(() => fail(new Error('更新用のプログラムから時間内に応答がありませんでした')), timeoutMs);
      waiter = {
        type,
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      send?.().catch(fail);
    });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.pipePath, () => { server.on('error', fail); resolve(); });
    });
    const ready = expect('ready', options.readyTimeoutMs ?? 180_000);
    // spawn が例外を投げても、待ちが宙に浮かないようにする
    try {
      child = options.spawn();
      child.once('error', (err) => fail(new Error(`更新用のプログラムを起動できませんでした: ${err.message}`)));
      child.once('exit', (code) => fail(new Error(`更新用のプログラムが途中で終わりました（終了コード ${code}）`)));
    } catch (err) {
      fail(new Error(`更新用のプログラムを起動できませんでした: ${(err as Error).message}`));
    }
    await ready;
  } catch (err) {
    abort();
    throw err;
  }

  return {
    abort,
    async go() {
      try {
        await expect('going', options.goingTimeoutMs ?? 10_000, () => sendMessage(socket!, { type: 'go' }));
      } catch (err) {
        abort();
        throw err;
      }
      server.close();
      socket?.end();
      child?.unref?.();
    },
  };
}
