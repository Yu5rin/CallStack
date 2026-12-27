import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CLIP_SAMPLES, SAMPLE_RATE, splitSpeech, type SampleRange } from '../speechSplit.ts';

/** 秒数と振幅の並びから試験用の音声を作る。振幅 0 は無音 */
function audio(parts: Array<[number, number]>, noise = 0): Int16Array {
  const out = new Int16Array(Math.round(parts.reduce((s, [sec]) => s + sec, 0) * SAMPLE_RATE));
  let pos = 0;
  let seed = 1;
  for (const [sec, amp] of parts) {
    for (let i = 0; i < Math.round(sec * SAMPLE_RATE); i++, pos++) {
      seed = (seed * 48271) % 2147483647;
      out[pos] = Math.round(amp * Math.sin(i / 5) + noise * (seed / 1073741824 - 1));
    }
  }
  return out;
}

const covers = (ranges: SampleRange[], fromSec: number, toSec: number): boolean =>
  ranges.some((r) => r.startSample <= fromSec * SAMPLE_RATE && r.endSample >= toSec * SAMPLE_RATE);

const assertOrdered = (ranges: SampleRange[], length: number): void => {
  let prev = 0;
  for (const r of ranges) {
    assert.ok(r.startSample >= prev && r.endSample > r.startSample && r.endSample <= length);
    assert.ok(r.endSample - r.startSample <= MAX_CLIP_SAMPLES);
    prev = r.endSample;
  }
};

test('空と完全な無音は区切りなし', () => {
  assert.deepEqual(splitSpeech(new Int16Array(0)), []);
  assert.deepEqual(splitSpeech(new Int16Array(SAMPLE_RATE * 5)), []);
});

test('ごく短い音声はそのまま全体を1つにする', () => {
  const s = audio([[0.1, 8000]]);
  assert.deepEqual(splitSpeech(s), [{ startSample: 0, endSample: s.length }]);
});

test('長い無音で区切り、余白を付け、無音だけの部分は捨てる', () => {
  const s = audio([[2, 0], [5, 8000], [6, 0], [5, 8000], [2, 0]]);
  const r = splitSpeech(s);
  assert.equal(r.length, 2);
  assert.ok(covers([r[0]], 1.85, 7.15));
  assert.ok(covers([r[1]], 12.85, 18.15));
  assert.ok(r[0].startSample > 1.5 * SAMPLE_RATE && r[1].endSample < 18.5 * SAMPLE_RATE);
  assertOrdered(r, s.length);
});

test('短い発話は近くの区切りとまとめる', () => {
  const r = splitSpeech(audio([[1, 0], [1, 8000], [0.8, 0], [1, 8000], [3, 0]]));
  assert.equal(r.length, 1);
  assert.ok(covers(r, 1, 3.8));
});

test('小さな電話音声と弱い雑音でも発話を落とさない', () => {
  const s = audio([[3, 0], [4, 120], [3, 0], [4, 120], [3, 0]], 8);
  const r = splitSpeech(s);
  assert.ok(covers(r, 3, 7));
  assert.ok(covers(r, 10, 14));
  assert.equal(r.length, 2);
});

test('大きい声と小さい声が混ざっても小さい方を落とさない', () => {
  const r = splitSpeech(audio([[2, 0], [20, 12000], [2, 0], [3, 300], [2, 0]], 10));
  assert.ok(covers(r, 24, 27));
});

test('切れ目の無い長い発話は上限以内で静かな所を切り、全体を覆う', () => {
  const s = audio([[20, 8000], [0.3, 100], [20, 8000], [0.3, 100], [20, 8000]]);
  const r = splitSpeech(s);
  assertOrdered(r, s.length);
  assert.equal(r[0].startSample, 0);
  assert.equal(r[r.length - 1].endSample, s.length);
  for (let i = 1; i < r.length; i++) assert.equal(r[i].startSample, r[i - 1].endSample);
  const firstCut = r[0].endSample / SAMPLE_RATE;
  assert.ok(firstCut >= 20 && firstCut <= 20.3, `cut=${firstCut}`);
});

test('検出できないが無音でもない場合は、全体を一定の長さに分ける', () => {
  const s = new Int16Array(SAMPLE_RATE * 31);
  for (let i = 0; i < s.length; i += 2) s[i] = 1; // ごく小さな音
  const r = splitSpeech(s);
  assertOrdered(r, s.length);
  assert.equal(r[0].startSample, 0);
  assert.equal(r[r.length - 1].endSample, s.length);
  for (let i = 1; i < r.length; i++) assert.equal(r[i].startSample, r[i - 1].endSample);
});

test('数時間の録音も扱える', () => {
  const s = new Int16Array(SAMPLE_RATE * 3600 * 2);
  for (let i = 0; i < s.length; i++) if (i % (SAMPLE_RATE * 10) < SAMPLE_RATE * 6) s[i] = i % 2 ? 3000 : -3000;
  const r = splitSpeech(s);
  assert.equal(r.length, 720);
  assertOrdered(r, s.length);
});
