import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignSpeakers, cutRangesAtChanges, findSpeakerChanges, overallProgress, parseDiarizeJson, speakerFor,
  type SpeakerTurn,
} from '../diarizeUtil.ts';
import { FRAME_SAMPLES, MIN_CLIP_SAMPLES, SAMPLE_RATE } from '../speechSplit.ts';
import { renameSpeaker, segmentLine, speakerName, transcriptPlainText } from '../../shared/speakers.ts';

const turn = (start: number, end: number, speaker: number): SpeakerTurn => ({ start, end, speaker });

test('前後が1秒以上の交代だけを返す', () => {
  assert.deepEqual(findSpeakerChanges([turn(0, 3, 1), turn(4, 6, 2)]), [3.5]);
  // 重なって交代したら、重なりの真ん中
  assert.deepEqual(findSpeakerChanges([turn(0, 3, 1), turn(2, 6, 2)]), [2.5]);
});

test('短い相づちと、相手の話に重なった発話では切らない', () => {
  assert.deepEqual(findSpeakerChanges([turn(0, 3, 1), turn(3.2, 3.8, 2), turn(4, 7, 1)]), []);
  assert.deepEqual(findSpeakerChanges([turn(0, 10, 1), turn(3, 5, 2)]), []);
  assert.deepEqual(findSpeakerChanges([turn(0, 0.8, 1), turn(1, 5, 2)]), []);
  assert.deepEqual(findSpeakerChanges([]), []);
});

test('相づちで分かれた発話は1つに数える', () => {
  const turns = [turn(0, 0.8, 1), turn(0.9, 1.3, 2), turn(1.4, 2.2, 1), turn(3, 5, 2)];
  assert.deepEqual(findSpeakerChanges(turns), [2.6]);
});

test('交代の前後 0.3 秒でいちばん静かなフレームで切る', () => {
  const db = new Float32Array(500).fill(-20);
  db[160] = -60; // 3.2 秒
  db[100] = -90; // 範囲の外の静けさは使わない
  const ranges = [{ startSample: 0, endSample: 10 * SAMPLE_RATE }];
  assert.deepEqual(cutRangesAtChanges(ranges, db, [3]), [
    { startSample: 0, endSample: 160 * FRAME_SAMPLES },
    { startSample: 160 * FRAME_SAMPLES, endSample: 10 * SAMPLE_RATE },
  ]);
});

test('切ると短くなりすぎる所と、区切りの外の交代では切らない', () => {
  const db = new Float32Array(500).fill(-20);
  const ranges = [{ startSample: 0, endSample: 5 * SAMPLE_RATE }];
  assert.deepEqual(cutRangesAtChanges(ranges, db, [0, 5, 7]), ranges);
  // 区切りの端から 0.5 秒以内は、すでに切れているとみなす
  assert.deepEqual(cutRangesAtChanges(ranges, db, [0.4, 4.6]), ranges);
  for (const r of cutRangesAtChanges(ranges, db, [0.55, 4.45])) {
    assert.ok(r.endSample - r.startSample >= MIN_CLIP_SAMPLES);
  }
  const short = [{ startSample: 0, endSample: MIN_CLIP_SAMPLES * 1.5 }];
  assert.deepEqual(cutRangesAtChanges(short, db, [0.2]), short);
});

test('重なりがいちばん長い話者を割り当てる', () => {
  const turns = [turn(0, 2, 5), turn(1, 6, 3)];
  assert.equal(speakerFor(0, 6, turns), 3);
  assert.equal(speakerFor(0, 1.5, turns), 5);
  assert.equal(speakerFor(8, 9, turns), undefined);
});

test('番号は最初に話した順に振り直す。当たらない行には付けない', () => {
  const segments = [
    { start: 0, end: 1, text: 'a' }, { start: 2, end: 3, text: 'b' },
    { start: 4, end: 5, text: 'c' }, { start: 8, end: 9, text: 'd' },
  ];
  const out = assignSpeakers(segments, [turn(0, 1, 4), turn(2, 3, 1), turn(4, 5, 4)]);
  assert.deepEqual(out.map((s) => s.speaker), [1, 2, 1, undefined]);
});

test('壊れた出力は例外にする', () => {
  assert.deepEqual(parseDiarizeJson('{"file":"a","segments":[{"start":0.5,"end":1,"speaker":2}]}'), [turn(0.5, 1, 2)]);
  assert.deepEqual(parseDiarizeJson('{"segments":[]}'), []);
  for (const bad of ['', '{', 'null', '{}', '{"segments":[null]}', '{"segments":[{"start":"0","end":1,"speaker":1}]}',
    '{"segments":[{"start":2,"end":1,"speaker":1}]}']) {
    assert.throws(() => parseDiarizeJson(bad), /読み取れません/, bad);
  }
});

test('話者を分けるときも、進み具合は戻らない', () => {
  for (const [plan, order] of [
    ['before', ['convert', 'speakers', 'transcribe']],
    ['after', ['convert', 'transcribe', 'speakers']],
    ['none', ['convert', 'transcribe']],
  ] as const) {
    let last = 0;
    for (const stage of order) {
      for (const p of [0, 50, 100]) {
        const overall = overallProgress(stage, p, plan);
        assert.ok(overall >= last, `${plan} ${stage} ${p}`);
        last = overall;
      }
    }
    assert.equal(last, 100);
  }
});

test('文章にするとき、2人以上なら「名前: 本文」。1人と旧データは本文のまま', () => {
  const base = { language: 'ja', model: 'm', createdAt: '' };
  const two = renameSpeaker({
    ...base,
    text: 'はい\nどうも',
    segments: [{ start: 0, end: 1, text: 'はい', speaker: 1 }, { start: 1, end: 2, text: 'どうも', speaker: 2 }],
  }, 2, ' 佐藤 ');
  assert.equal(transcriptPlainText(two), '話者1: はい\n佐藤: どうも');
  assert.equal(speakerName(renameSpeaker(two, 2, ''), 2), '話者2');
  const one = { ...two, segments: two.segments!.map((s) => ({ ...s, speaker: 1 })) };
  assert.equal(transcriptPlainText(one), 'はい\nどうも');
  assert.equal(segmentLine(one, one.segments[0]), 'はい');
  const old = { ...base, text: 'はい', segments: [{ start: 0, end: 1, text: 'はい' }] };
  assert.equal(transcriptPlainText(old), 'はい');
});
