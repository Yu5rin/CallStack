import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildWhisperRun } from '../whisperArgs.ts';

const data = 'C:\\追加\\CallStack\\data';
const base = {
  workDir: `${data}\\whisper-work`,
  model: `${data}\\models\\ggml-tiny.bin`,
  wav: `${data}\\whisper-work\\tts-1.wav`,
  outBase: `${data}\\whisper-work\\tts-1`,
  language: 'ja',
  threads: 4,
};

test('パスは作業フォルダからの相対パスになり、日本語を含まない', () => {
  const run = buildWhisperRun(base, path.win32);
  assert.equal(run.cwd, base.workDir);
  assert.deepEqual(run.args, ['@tts-1.args']);
  assert.equal(run.argsFile, `${base.workDir}\\tts-1.args`);
  assert.deepEqual(run.argsContent.split('\n'), [
    '-m', '..\\models\\ggml-tiny.bin', '-f', 'tts-1.wav', '-of', 'tts-1',
    '-oj', '-l', 'ja', '-t', '4', '-pp', '',
  ]);
});

test('用語ヒントは 1 行にまとめて渡す', () => {
  const run = buildWhisperRun({ ...base, prompt: ' 見積書、\r\n納期\n' }, path.win32);
  assert.deepEqual(run.argsContent.split('\n').slice(-3), ['--prompt', '見積書、 納期', '']);
});

test('用語ヒントが空白だけなら渡さない', () => {
  assert.ok(!buildWhisperRun({ ...base, prompt: ' \n ' }, path.win32).argsContent.includes('--prompt'));
});
