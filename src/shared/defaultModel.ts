import type { TranscriptionSettings } from './types';

/**
 * 標準の文字起こしモデルを Haas-ja にしたときの、既存の設定の引き継ぎ。
 * 選んでいるモデルがダウンロード済みならそのまま。未ダウンロードで言語が英語でなければ
 * 一度だけ Haas-ja に切り替える。判定済みの印を残し、後で選び直したモデルは上書きしない。
 * 変更が無ければ（判定済みなら）null。
 */
export function migrateDefaultModel(
  t: TranscriptionSettings,
  selectedDownloaded: boolean,
): TranscriptionSettings | null {
  if (t.haasDefaultChecked) return null;
  const keep = selectedDownloaded || t.language === 'en';
  return { ...t, model: keep ? t.model : 'haas-ja-v1.5', haasDefaultChecked: true };
}
