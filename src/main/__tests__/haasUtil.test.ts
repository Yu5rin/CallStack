import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clipFileName, createLineReader, encodeWav16kMono, isIllegalInstruction, makeBatches, parseHaasLine, parseWav16kMono,
} from '../haasUtil.ts';

test('WAV は書いたとおりに読める。短いものは無音で埋める', () => {
  const s = Int16Array.from([1, -2, 32767, -32768]);
  assert.deepEqual([...parseWav16kMono(encodeWav16kMono(s))], [...s]);
  assert.equal(parseWav16kMono(encodeWav16kMono(s, 4800)).length, 4800);
});

test('data の前に別のチャンクがある WAV（ヘッダが 44 バイトでない）も読める', () => {
  const base = encodeWav16kMono(Int16Array.from([10, 20, 30]));
  // 奇数サイズのチャンクは1バイトの詰め物が入る
  const extra = Buffer.from([0x4c, 0x49, 0x53, 0x54, 3, 0, 0, 0, 1, 2, 3, 0]);
  const buf = Buffer.concat([base.subarray(0, 36), extra, base.subarray(36)]);
  assert.deepEqual([...parseWav16kMono(buf)], [10, 20, 30]);
});

test('形式の違う WAV は日本語のエラーにする', () => {
  const buf = encodeWav16kMono(new Int16Array(2));
  buf.writeUInt32LE(8000, 24);
  assert.throws(() => parseWav16kMono(buf), /音声データ/);
  assert.throws(() => parseWav16kMono(Buffer.from('not a wav')), /音声データ/);
});

test('まとまりは上限で分け、1件だけのまとまりを作らない', () => {
  const items = (n: number, seconds = 1) => Array.from({ length: n }, () => ({ seconds }));
  const sizes = (b: unknown[][]) => b.map((x) => x.length);
  assert.deepEqual(sizes(makeBatches(items(0))), []);
  assert.deepEqual(sizes(makeBatches(items(1))), [1]);
  assert.deepEqual(sizes(makeBatches(items(301))), [299, 2]);
  assert.deepEqual(sizes(makeBatches(items(601))), [300, 299, 2]);
  assert.deepEqual(sizes(makeBatches(items(5), 2)), [2, 3]);
  assert.deepEqual(sizes(makeBatches(items(50, 28), 300, 600)), [21, 21, 8]);
  assert.equal(clipFileName(0), '0001.wav');
});

test('出力は、分割されて届いた日本語も行に戻せる', () => {
  const lines: string[] = [];
  const reader = createLineReader((l) => lines.push(l));
  const bytes = Buffer.from('0001.wav\tこんにちは\r\n0002.wav\t\n末尾', 'utf-8');
  for (const b of bytes) reader.push(Buffer.from([b]));
  reader.end();
  assert.deepEqual(lines, ['0001.wav\tこんにちは', '0002.wav\t', '末尾']);
});

test('ファイルが2つ以上なら名前付き、1つだけなら本文のみとして解釈する', () => {
  const names = ['0001.wav', '0002.wav'];
  assert.deepEqual(parseHaasLine('0002.wav\tはい', names), { name: '0002.wav', text: 'はい' });
  assert.deepEqual(parseHaasLine('0001.wav\t', names), { name: '0001.wav', text: '' });
  assert.equal(parseHaasLine('関係のない行', names), null);
  assert.deepEqual(parseHaasLine('はい', ['0001.wav']), { name: '0001.wav', text: 'はい' });
  assert.deepEqual(parseHaasLine('', ['0001.wav']), { name: '0001.wav', text: '' });
});

test('非対応命令で落ちた終了コードを見分ける', () => {
  assert.ok(isIllegalInstruction(0xc000001d, null));
  assert.ok(isIllegalInstruction(-1073741795, null));
  assert.ok(isIllegalInstruction(null, 'SIGILL'));
  assert.ok(!isIllegalInstruction(1, null));
});
