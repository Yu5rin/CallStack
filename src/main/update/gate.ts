/** 更新を始めてよいか。録音・記録・文字起こしなどを中断しないことが最優先。 */
export interface GateInput {
  activeCall: boolean;
  recording: boolean;
  finalizing: boolean;
  transcriptionBusy: boolean;
  modelDownload: boolean;
  live: boolean;
  importing: boolean;
}

/** 始められない理由。始めてよければ null。 */
export function gateReason(i: GateInput): string | null {
  if (i.activeCall) return '記録が進行中です。終了してから更新してください。';
  if (i.recording) return '録音中です。録音を終えてから更新してください。';
  if (i.finalizing) return '録音の保存中です。終わってから更新してください。';
  if (i.transcriptionBusy) return '文字起こしの実行中または待機中です。終わってから更新してください。';
  if (i.modelDownload) return 'モデルなどのダウンロード中です。終わってから更新してください。';
  if (i.live) return 'ライブ文字起こし中です。終わってから更新してください。';
  if (i.importing) return '音声の取り込み中です。終わってから更新してください。';
  return null;
}
