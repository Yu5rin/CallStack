import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SEND_SAMPLES, PhraseTracker, SendPacer, encodeLiveFrame, liveThreadCount,
  newCommittedText, parseLiveLine, sendIntervalSec,
} from '../haasLiveLogic.ts';

const audio = (sec: number, amp = 0): Int16Array => {
  const a = new Int16Array(Math.round(sec * 16000));
  if (amp) for (let i = 0; i < a.length; i++) a[i] = i % 2 ? amp : -amp;
  return a;
};

test('スレッド数は論理コアの半分で、2〜8', () => {
  assert.deepEqual([1, 4, 8, 12, 32].map(liveThreadCount), [2, 2, 4, 6, 8]);
});

test('送る間隔は計算時間の3倍を 0.6〜4 秒に収める', () => {
  assert.equal(sendIntervalSec(0), 0.6);
  assert.equal(sendIntervalSec(0.5), 1.5);
  assert.equal(sendIntervalSec(10), 4);
});

test('返事待ちの間は送らず、貯まった音声を次にまとめて送る', () => {
  const p = new SendPacer();
  p.push(audio(0.25, 100));
  assert.equal(p.take(0)?.length, 4000);
  p.push(audio(1, 100));
  p.push(audio(1, 100));
  assert.equal(p.take(5000), null);          // 返事待ち
  assert.equal(p.reply(500), 0.5);
  assert.equal(p.intervalSec, 1.5);
  assert.equal(p.take(1000), null);          // 間隔が空いていない
  assert.equal(p.waitMs(1000), 500);
  assert.equal(p.take(1500)?.length, 32000);
  assert.equal(p.pendingSamples, 0);
});

test('大きく遅れても捨てずに 30 秒ずつ取り出し、順番を保つ', () => {
  const p = new SendPacer();
  for (let i = 0; i < 65; i++) p.push(new Int16Array(16000).fill(i));
  const first = p.take(0)!;
  assert.equal(first.length, MAX_SEND_SAMPLES);
  const rest = p.takeAll();
  assert.deepEqual(rest.map((x) => x.length), [MAX_SEND_SAMPLES, 5 * 16000]);
  assert.equal(rest[0][0], 30);
  assert.equal(rest[1][rest[1].length - 1], 64);
});

test('送る形式は uint32 の個数と float32 の PCM', () => {
  const b = encodeLiveFrame(new Int16Array([16384, -32768]));
  assert.equal(b.readUInt32LE(0), 2);
  assert.equal(b.readFloatLE(4), 0.5);
  assert.equal(b.readFloatLE(8), -1);
});

test('出力行と確定テキストの差分', () => {
  assert.deepEqual(parseLiveLine('確定\t下書き'), { type: 'progress', committed: '確定', draft: '下書き' });
  assert.deepEqual(parseLiveLine('\t'), { type: 'progress', committed: '', draft: '' });
  assert.deepEqual(parseLiveLine('全文'), { type: 'final', committed: '全文' });
  assert.equal(newCommittedText('', 'おはよう。'), 'おはよう。');
  assert.equal(newCommittedText('おはよう。', 'おはよう。 次です。'), '次です。');
  assert.equal(newCommittedText('おはよう。', 'おはよう。'), '');
  assert.equal(newCommittedText('おはよう。次', 'おはよう。'), '');
  assert.equal(newCommittedText('あいう', 'あいえお'), 'お');   // 途中が変わっても出し直さない
  assert.equal(newCommittedText('あいう', 'かき'), 'かき');     // 作り直された場合
});

test('発話の開始と終了の位置を追う', () => {
  const t = new PhraseTracker();
  for (const part of [audio(2), audio(3, 3000), audio(1.5), audio(2, 3000)]) t.push(part);
  assert.deepEqual(t.takeClosed(), [{ startSec: 2, endSec: 5 }]);
  assert.equal(t.openStartSec(), 6.5);
  t.flush();
  assert.deepEqual(t.takeClosed(), [{ startSec: 6.5, endSec: 8.5 }]);
});

test('区切り方は音声の分け方に依存せず、長い発話は 14 秒までで切る', () => {
  const all = new Int16Array(30 * 16000);
  all.set(audio(20, 3000), 16000);
  const spans = (size: number) => {
    const t = new PhraseTracker();
    for (let i = 0; i < all.length; i += size) t.push(all.subarray(i, i + size));
    t.flush();
    return t.takeClosed();
  };
  const a = spans(all.length);
  assert.deepEqual(spans(1234), a);
  assert.equal(a.length, 2);
  assert.equal(a[0].startSec, 1);
  assert.ok(a[0].endSec <= 15 && a[0].endSec >= 12);
  assert.ok(Math.abs(a[1].startSec - a[0].endSec) <= 0.1);
  assert.ok(Math.abs(a[1].endSec - 21) <= 0.1);
});

test('区切りに含まれる小さな雑音は、開始と終了の時刻に含めない', () => {
  const t = new PhraseTracker();
  // 無音 → 小さな雑音 → 声 → 小さな雑音 → 無音
  for (const part of [audio(1), audio(0.5, 100), audio(2, 3000), audio(0.5, 100), audio(1.5)]) t.push(part);
  assert.deepEqual(t.takeClosed(), [{ startSec: 1.5, endSec: 3.5 }]);
});
