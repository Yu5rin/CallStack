/**
 * 話者の名前の決め方と、文字起こしを文章にするときの「名前: 本文」。
 * 画面と書き出しで同じものを使う。外の世界に触れない。
 */
import type { CallTranscript, TranscriptSegment } from './types';

/** 出てくる話者の番号（小さい順） */
export function speakerIds(segments: readonly TranscriptSegment[] | undefined): number[] {
  const ids = new Set<number>();
  for (const s of segments ?? []) if (s.speaker !== undefined) ids.add(s.speaker);
  return [...ids].sort((a, b) => a - b);
}

/** 話者を表示するか。1人だけなら出さない */
export function hasMultipleSpeakers(transcript: CallTranscript): boolean {
  return speakerIds(transcript.segments).length >= 2;
}

/** 付けた名前。無ければ「話者N」 */
export function speakerName(transcript: CallTranscript, speaker: number): string {
  return transcript.speakerNames?.[String(speaker)] || `話者${speaker}`;
}

/** 名前を変えた写しを返す。空にすると「話者N」に戻る */
export function renameSpeaker(transcript: CallTranscript, speaker: number, name: string): CallTranscript {
  const names = { ...transcript.speakerNames };
  if (name.trim()) names[String(speaker)] = name.trim();
  else delete names[String(speaker)];
  return { ...transcript, speakerNames: Object.keys(names).length ? names : undefined };
}

/** 行の本文。話者が2人以上の記録では「名前: 本文」 */
export function segmentLine(transcript: CallTranscript, segment: TranscriptSegment): string {
  if (segment.speaker === undefined || !hasMultipleSpeakers(transcript)) return segment.text;
  return `${speakerName(transcript, segment.speaker)}: ${segment.text}`;
}

/** 文字起こし全体の文章。話者が2人未満なら本文（text）そのまま */
export function transcriptPlainText(transcript: CallTranscript): string {
  if (!hasMultipleSpeakers(transcript)) return transcript.text;
  return transcript.segments!.map((s) => segmentLine(transcript, s)).join('\n');
}
