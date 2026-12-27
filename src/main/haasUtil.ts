/**
 * Haas-ja の文字起こしで使う、外の世界に触れない部品
 * （WAV の読み書き・まとめ処理の区切り・出力行の解釈・終了コードの判定）。
 */
import { StringDecoder } from 'node:string_decoder';

/**
 * WAV（16kHz・モノラル・16bit PCM）の RIFF チャンクをたどってサンプルを取り出す。
 * ヘッダは 44 バイトとは限らない（ffmpeg は LIST チャンクを挟む）。
 * 可能な限り元のバッファをそのまま参照し、コピーしない。
 */
export function parseWav16kMono(buf: Buffer): Int16Array {
  const bad = (why: string): never => {
    throw new Error(`音声データ（WAV）を読み取れませんでした: ${why}`);
  };
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    bad('RIFF/WAVE 形式ではありません');
  }
  let formatOk = false;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) bad('fmt チャンクが壊れています');
      const format = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const rate = buf.readUInt32LE(body + 4);
      const bits = buf.readUInt16LE(body + 14);
      // 0xFFFE は拡張形式（中身は PCM）
      if ((format !== 1 && format !== 0xfffe) || channels !== 1 || rate !== 16000 || bits !== 16) {
        bad('16kHz・モノラル・16bit ではありません');
      }
      formatOk = true;
    } else if (id === 'data') {
      if (!formatOk) bad('fmt チャンクがありません');
      // 書きかけでサイズが合わない場合は、ファイルの末尾までを使う
      const bytes = Math.min(size, buf.length - body);
      const count = Math.floor(bytes / 2);
      if ((buf.byteOffset + body) % 2 === 0) {
        return new Int16Array(buf.buffer, buf.byteOffset + body, count);
      }
      const copy = new Int16Array(count);
      new Uint8Array(copy.buffer).set(buf.subarray(body, body + count * 2));
      return copy;
    }
    pos = body + size + (size & 1);
  }
  return bad('data チャンクがありません');
}

/** サンプルを WAV ファイルの中身にする。minSamples に満たなければ末尾を無音で埋める */
export function encodeWav16kMono(samples: Int16Array, minSamples = 0): Buffer {
  const count = Math.max(samples.length, minSamples);
  const buf = Buffer.alloc(44 + count * 2);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + count * 2, 4);
  buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);       // PCM
  buf.writeUInt16LE(1, 22);       // モノラル
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(count * 2, 40);
  Buffer.from(samples.buffer, samples.byteOffset, samples.length * 2).copy(buf, 44);
  return buf;
}

/** 区切りのファイル名（コマンドラインを短く保つため ASCII の連番にする） */
export function clipFileName(index: number): string {
  return `${String(index + 1).padStart(4, '0')}.wav`;
}

/**
 * 1回のプロセスに渡すまとまりに分ける。
 * コマンドライン長（Windows は 32767 文字）と、起動時に全 WAV を読み込む分のメモリを抑える。
 * haas-gguf はファイルが1つだけだと出力形式が変わるため、全体が1件のとき以外は
 * 1件だけのまとまりを作らない。
 */
export function makeBatches<T extends { seconds: number }>(items: readonly T[], maxFiles = 300, maxSeconds = 600): T[][] {
  const batches: T[][] = [];
  let cur: T[] = [];
  let sec = 0;
  for (const item of items) {
    if (cur.length >= 2 && (cur.length >= maxFiles || sec + item.seconds > maxSeconds)) {
      batches.push(cur);
      cur = [];
      sec = 0;
    }
    cur.push(item);
    sec += item.seconds;
  }
  if (cur.length) batches.push(cur);
  if (batches.length > 1 && batches[batches.length - 1].length === 1) {
    const last = batches[batches.length - 1];
    const prev = batches[batches.length - 2];
    if (prev.length > 2) last.unshift(prev.pop()!);
    else prev.push(batches.pop()![0]);
  }
  return batches;
}

/** 標準出力を行に分ける。マルチバイト文字が分割して届いても壊れないようにする */
export function createLineReader(onLine: (line: string) => void): { push(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  const emit = (text: string): void => {
    rest += text;
    let nl = rest.indexOf('\n');
    while (nl >= 0) {
      onLine(rest.slice(0, nl).replace(/\r$/, ''));
      rest = rest.slice(nl + 1);
      nl = rest.indexOf('\n');
    }
  };
  return {
    push: (chunk) => emit(decoder.write(chunk)),
    end: () => {
      emit(decoder.end());
      if (rest) onLine(rest.replace(/\r$/, ''));
      rest = '';
    },
  };
}

/**
 * haas-gguf の出力1行を解釈する。
 * ファイルが2つ以上なら「ファイル名<TAB>本文」、1つだけなら本文のみ。
 * 対象外の行は null。
 */
export function parseHaasLine(line: string, names: readonly string[]): { name: string; text: string } | null {
  if (names.length === 1) return { name: names[0], text: line.trim() };
  const tab = line.indexOf('\t');
  if (tab < 0) return null;
  const name = line.slice(0, tab);
  if (!names.includes(name)) return null;
  return { name, text: line.slice(tab + 1).trim() };
}

/** CPU が対応していない命令で落ちたか（Windows の 0xC000001D、Linux 等の SIGILL） */
export function isIllegalInstruction(code: number | null, signal: string | null): boolean {
  return signal === 'SIGILL' || code === 0xc000001d || code === -1073741795;
}
