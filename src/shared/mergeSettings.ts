import { DEFAULT_SETTINGS, type Settings } from './types.ts';

/**
 * parsed.settings（旧バージョンや破損復旧時の断片的な値）を DEFAULT_SETTINGS と
 * ネストしたオブジェクトごとにマージし、常にフル充填された Settings を返す。
 * init() と restoreFromJson() で同じロジックを共有するための共通ヘルパー。
 */
export function mergeSettings(partial: Partial<Settings> | undefined): Settings {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...(partial ?? {}) };
  // Ensure nested objects are fully populated (handle older versions)
  settings.shortcuts = {
    ...DEFAULT_SETTINGS.shortcuts,
    ...(partial?.shortcuts ?? {}),
  };
  // v1.9.0 以前の 'Control+' 表記を 'Ctrl+' へ移行（accelerator としては等価）
  for (const k of Object.keys(settings.shortcuts) as Array<keyof typeof settings.shortcuts>) {
    settings.shortcuts[k] = settings.shortcuts[k].replace(/\bControl\b/g, 'Ctrl');
  }
  settings.recording = {
    ...DEFAULT_SETTINGS.recording,
    ...(partial?.recording ?? {}),
    callSource: {
      ...DEFAULT_SETTINGS.recording.callSource,
      ...(partial?.recording?.callSource ?? {}),
    },
    meetingSource: {
      ...DEFAULT_SETTINGS.recording.meetingSource,
      ...(partial?.recording?.meetingSource ?? {}),
    },
  };
  // v1.4 以前の recording.source ('mic' | 'mic+system') からの移行
  const legacySource = (partial?.recording as { source?: string } | undefined)?.source;
  if (legacySource && !partial?.recording?.callSource) {
    const system = legacySource === 'mic+system';
    settings.recording.callSource = { mic: true, system, systemScope: 'screen' };
    settings.recording.meetingSource = { mic: true, system, systemScope: 'screen' };
  }
  delete (settings.recording as { source?: string }).source;
  settings.transcription = {
    ...DEFAULT_SETTINGS.transcription,
    ...(partial?.transcription ?? {}),
    modelDownloaded: {
      ...(partial?.transcription?.modelDownloaded ?? {}),
    },
  };
  // 廃止した項目（自動入れ替え）は、古い設定ファイルに残っていても引き継がない
  delete (settings as unknown as Record<string, unknown>).autoUpdateEnabled;
  delete (settings as unknown as Record<string, unknown>).autoInstallUpdates;
  if (typeof settings.updateSource !== 'string') settings.updateSource = '';
  return settings;
}
