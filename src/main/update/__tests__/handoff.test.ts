import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { startHandoff } from '../handoff.ts';
import { makePipePath, sendMessage } from '../protocol.ts';

const child = () => {
  const c = Object.assign(new EventEmitter(), { killed: false, kill() { c.killed = true; } });
  return c;
};

test('ready が来ない・子が落ちる・起動できないときは中止して子を止める', async () => {
  const silent = child();
  await assert.rejects(startHandoff({ pipePath: makePipePath(), spawn: () => silent, readyTimeoutMs: 30 }));
  assert.equal(silent.killed, true);
  const dead = child();
  await assert.rejects(startHandoff({
    pipePath: makePipePath(),
    spawn: () => { setTimeout(() => dead.emit('exit', 1), 10); return dead; },
  }), /終了コード 1/);
  await assert.rejects(startHandoff({ pipePath: makePipePath(), spawn: () => { throw new Error('no'); } }), /起動できません/);
});

test('going が来なければ中止する', async () => {
  const pipe = makePipePath();
  const c = child();
  let socket!: net.Socket;
  const handoff = await startHandoff({
    pipePath: pipe,
    spawn: () => {
      socket = net.connect(pipe, () => { void sendMessage(socket, { type: 'ready' }); });
      socket.on('error', () => {});
      socket.resume();
      return c;
    },
    goingTimeoutMs: 30,
  });
  await assert.rejects(handoff.go());
  assert.equal(c.killed, true);
  socket.destroy();
});
