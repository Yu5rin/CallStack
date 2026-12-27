import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { WhisperModel } from '../shared/types';
import { getDirs } from './paths';
import { downloadTo } from './whisperBinary';

const HF_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

const MODEL_FILES: Record<WhisperModel, string> = {
  tiny:   'ggml-tiny.bin',
  base:   'ggml-base.bin',
  small:  'ggml-small.bin',
  medium: 'ggml-medium.bin',
  'large-v3-turbo': 'ggml-large-v3-turbo.bin',
  // Kotoba-Whisper v2.0（日本語特化・distil 系で高速）の ggml
  'kotoba-v2': 'ggml-kotoba-whisper-v2.0.bin',
  // Haas-ja v1.5（日本語専用。whisper.cpp ではなく同梱の haas-gguf で使う）
  'haas-ja-v1.5': 'haas-ja-v1.5-q4_k.gguf',
};

/** 版を固定して配布しているモデルは、ダウンロード後にサイズと SHA256 を照合する */
const MODEL_CHECKS: Partial<Record<WhisperModel, { bytes: number; sha256: string }>> = {
  'haas-ja-v1.5': {
    bytes: 360813344,
    sha256: 'fe234ae245c963b980c11db1a4f77bac202442d73224baa2846b5e2748f1a820',
  },
};

async function verifyDownload(model: WhisperModel, file: string): Promise<void> {
  const expected = MODEL_CHECKS[model];
  if (!expected) return;
  const fail = (): never => {
    throw new Error('ダウンロードしたモデルが壊れているか、想定と異なります。もう一度ダウンロードしてください');
  };
  if ((await fs.stat(file)).size !== expected.bytes) fail();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  if (hash.digest('hex') !== expected.sha256) fail();
}

/**
 * モデルごとのダウンロード候補 URL（上から順に試す）。
 * Kotoba-Whisper は whisper.cpp 本家リポジトリに無いため、配布 ggml を候補として持つ。
 */
function modelUrls(model: WhisperModel): string[] {
  const file = MODEL_FILES[model];
  if (model === 'haas-ja-v1.5') {
    return [
      `https://huggingface.co/third-intelligence/Haas-ja-v1.5-GGUF/resolve/eee41edbda83f73f995d07d05a6e4444dbb32255/${file}`,
    ];
  }
  if (model === 'kotoba-v2') {
    return [
      `https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/main/${file}`,
      // 予備の配布ミラー（本家に無い場合のフォールバック）
      `https://huggingface.co/JhonVanced/whisper-kotoba-v2.0-ggml/resolve/main/${file}`,
    ];
  }
  return [`${HF_BASE}/${file}`];
}

export function getModelPath(model: WhisperModel): string {
  const { models } = getDirs();
  return path.join(models, MODEL_FILES[model]);
}

export async function isModelDownloaded(model: WhisperModel): Promise<boolean> {
  try {
    const stat = await fs.stat(getModelPath(model));
    return stat.size > 1024 * 1024;
  } catch {
    return false;
  }
}

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

// ダウンロード本体（タイムアウト・完全性検証・エラーメッセージ変換）は
// whisperBinary.ts の downloadTo を共通利用する。

export async function downloadModel(
  model: WhisperModel,
  onProgress: (p: DownloadProgress) => void,
): Promise<void> {
  const target = getModelPath(model);
  const tmp = target + '.part';
  await fs.mkdir(path.dirname(target), { recursive: true });

  const urls = modelUrls(model);
  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      await downloadTo(url, tmp, onProgress);
      await verifyDownload(model, tmp);
      await fs.rename(tmp, target);
      return;
    } catch (err) {
      lastErr = err as Error;
      await fs.unlink(tmp).catch(() => {});
    }
  }
  throw new Error(
    `モデルのダウンロードに失敗しました (${lastErr?.message ?? '不明'})。`
    + (model === 'kotoba-v2'
      ? '\nKotoba-Whisper の ggml が入手できない場合は、ggml-kotoba-whisper-v2.0.bin を手動で models フォルダに配置してください。'
      : ''),
  );
}
