/**
 * 保存していない編集の登録所。更新で再起動する前に「保存して更新／保存しない」を選べるようにする。
 * 編集のたびに増える「編集の版」をメインへ伝え、更新の準備中に編集されたら中止できるようにする。
 */
export interface UnsavedEntry {
  id: string;
  isDirty(): boolean;
  /** 保存する。できなければ例外 */
  save(): Promise<void>;
  discard(): void;
}

const entries = new Set<UnsavedEntry>();
let version = 0;
let suspended = false;
const resumeListeners = new Set<() => void>();

export function registerUnsaved(entry: UnsavedEntry): () => void {
  entries.add(entry);
  return () => { entries.delete(entry); };
}

export function hasUnsaved(): boolean {
  return [...entries].some((e) => e.isDirty());
}

export async function saveAllUnsaved(): Promise<void> {
  for (const e of [...entries]) {
    if (e.isDirty()) await e.save();
  }
}

export function discardAllUnsaved(): void {
  for (const e of [...entries]) e.discard();
}

export function editVersion(): number {
  return version;
}

export function bumpEditVersion(): void {
  version += 1;
  window.api?.update.editVersion(version);
}

/** 更新中は自動保存を止める（「保存しない」が途中の自動保存で破られないように） */
export function suspendAutosave(): void {
  suspended = true;
}

export function resumeAutosave(): void {
  suspended = false;
  for (const fn of [...resumeListeners]) fn();
}

export function isAutosaveSuspended(): boolean {
  return suspended;
}

export function onAutosaveResume(fn: () => void): () => void {
  resumeListeners.add(fn);
  return () => { resumeListeners.delete(fn); };
}
