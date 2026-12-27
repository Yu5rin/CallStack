/** 版（1.2.3）の読み取りと比較。electron に依存しない。 */
export type Version = readonly [number, number, number];

/**
 * タグの v と前後の空白は無視する。4桁目は無視する。
 * 「-beta」などの付いた版は、正式版と混ぜないよう読み取らない（null）。
 */
export function parseVersion(text: string | null | undefined): Version | null {
  const m = /^[vV]?(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?(?:\.\d{1,9})?$/.exec((text ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** 比較は必ず数値で行う（1.10.0 > 1.9.0）。正なら a が新しい。 */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function formatVersion(v: Version): string {
  return v.join('.');
}
