import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateDefaultModel } from '../../shared/defaultModel.ts';
import type { TranscriptionSettings } from '../../shared/types.ts';

const old = (patch: Partial<TranscriptionSettings> = {}): TranscriptionSettings => ({
  model: 'small', language: 'ja', modelDownloaded: {}, prompt: '', ...patch,
});

test('ダウンロード済みのモデルを選んでいる人はそのまま', () => {
  const r = migrateDefaultModel(old(), true)!;
  assert.equal(r.model, 'small');
  assert.equal(r.haasDefaultChecked, true);
});

test('未ダウンロードで英語以外なら Haas-ja に切り替える', () => {
  assert.equal(migrateDefaultModel(old(), false)!.model, 'haas-ja-v1.5');
  assert.equal(migrateDefaultModel(old({ language: 'auto' }), false)!.model, 'haas-ja-v1.5');
  assert.equal(migrateDefaultModel(old({ language: 'en' }), false)!.model, 'small');
});

test('判定は一度だけで、後で選び直したモデルは上書きしない', () => {
  const first = migrateDefaultModel(old(), false)!;
  assert.equal(migrateDefaultModel({ ...first, model: 'medium' }, false), null);
});

test('印の無い古いバックアップを復元した場合は改めて判定する', () => {
  // 古い設定には haasDefaultChecked が無い（DEFAULT_SETTINGS にも入れていない）
  const restored = old({ model: 'base' });
  assert.equal(migrateDefaultModel(restored, false)!.model, 'haas-ja-v1.5');
  assert.equal(migrateDefaultModel(restored, true)!.model, 'base');
});
