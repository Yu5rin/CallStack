/** 利用者の操作（または終了処理）で文字起こしを中断したことを表す */
export class TranscriptionCancelledError extends Error {
  constructor() {
    super('文字起こしをキャンセルしました');
    this.name = 'TranscriptionCancelledError';
  }
}
