import path from 'node:path';

/**
 * whisper-cli の起動内容を組み立てる（アプリと scripts/check-paths.mjs が共用する）。
 *
 * Windows の whisper-cli はコマンドラインを ANSI コードページで受け取る一方、
 * モデルのパスと用語ヒントは UTF-8 として扱う。そのまま渡すと、日本語を含む
 * インストール先ではモデルを開けず、日本語の用語ヒントは文字化けする。そこで
 *  - 引数は「@ファイル」（UTF-8、1 行 1 引数）で渡し、バイト列のまま届ける
 *  - パスは作業フォルダからの相対パスにして、途中の日本語を含めない
 *    （作業フォルダ自体は日本語を含んでよい。モデルは作業フォルダと同じ data 内に置く）
 */
export interface WhisperRunOptions {
  /** whisper-cli の作業フォルダ。引数ファイルもここに置く */
  workDir: string;
  model: string;
  wav: string;
  /** 出力ファイル名の拡張子を除いた部分 */
  outBase: string;
  language: string;
  threads: number;
  prompt?: string;
}

export interface WhisperRun {
  cwd: string;
  args: string[];
  argsFile: string;
  argsContent: string;
}

export function buildWhisperRun(o: WhisperRunOptions, p: path.PlatformPath = path): WhisperRun {
  const rel = (target: string) => p.relative(o.workDir, target);
  const lines = [
    '-m', rel(o.model),
    '-f', rel(o.wav),
    '-of', rel(o.outBase),
    '-oj',                      // タイムスタンプ付きの JSON を出力
    '-l', o.language,
    '-t', String(o.threads),
    '-pp',                      // 進捗を出力
  ];
  // 1 行が 1 引数になるので、改行などの制御文字は空白にする
  const prompt = (o.prompt ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (prompt) lines.push('--prompt', prompt);
  const name = `${p.basename(o.outBase)}.args`;
  return {
    cwd: o.workDir,
    args: [`@${name}`],
    argsFile: p.join(o.workDir, name),
    argsContent: `${lines.join('\n')}\n`,
  };
}
