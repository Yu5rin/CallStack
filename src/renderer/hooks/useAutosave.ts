import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  bumpEditVersion, isAutosaveSuspended, onAutosaveResume, registerUnsaved,
} from '../utils/unsavedEdits';

export type AutosaveStatus =
  | { state: 'idle' }
  | { state: 'saving' }
  | { state: 'saved'; at: string }
  | { state: 'error'; message: string };

const DEBOUNCE_MS = 600;

/**
 * フィールド単位の差分（dirty）を溜めておき、デバウンス後・blur時・レコード切替時に
 * まとめて保存する自動保存ユーティリティ。詳細ペイン（RecordDetail）から使う。
 *
 * - markDirty: 編集したフィールドだけを蓄積する（未編集フィールドは送らない）
 * - flush: 今すぐ保存する（blur・選択切替・アンマウント・ウィンドウ blur で呼ぶ）
 *
 * 保存に失敗した差分は捨てずに残す。更新の準備中（自動保存の停止中）は保存しない。
 */
export function useAutosave<T extends object>(save: (patch: Partial<T>) => Promise<void>) {
  const id = useId();
  const dirtyRef = useRef<Partial<T>>({});
  const inflightRef = useRef<Promise<void>>(Promise.resolve());
  const savingRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const [status, setStatus] = useState<AutosaveStatus>({ state: 'idle' });

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /** 溜まった差分を保存する。失敗したら差分を戻して例外 */
  const commit = useCallback((): Promise<void> => {
    clearTimer();
    const patch = dirtyRef.current;
    if (Object.keys(patch).length === 0) return inflightRef.current;
    dirtyRef.current = {};
    savingRef.current += 1;
    setStatus({ state: 'saving' });
    const task = saveRef.current(patch).then(
      () => { savingRef.current -= 1; setStatus({ state: 'saved', at: new Date().toISOString() }); },
      (err) => {
        savingRef.current -= 1;
        dirtyRef.current = { ...patch, ...dirtyRef.current };
        setStatus({ state: 'error', message: err instanceof Error ? err.message : String(err) });
        throw err;
      },
    );
    inflightRef.current = task.catch(() => {});
    return task;
  }, []);

  const flush = useCallback(() => {
    if (isAutosaveSuspended()) return;
    commit().catch(() => {});
  }, [commit]);

  const markDirty = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    dirtyRef.current = { ...dirtyRef.current, [key]: value };
    bumpEditVersion();
    clearTimer();
    timerRef.current = window.setTimeout(flush, DEBOUNCE_MS);
  }, [flush]);

  const hasDirty = useCallback(() => Object.keys(dirtyRef.current).length > 0, []);
  const isDirty = useCallback(<K extends keyof T>(key: K) => key in dirtyRef.current, []);

  // ウィンドウが背面に回ったとき（blur）・アプリ終了直前（beforeunload）にも保存する
  useEffect(() => {
    window.addEventListener('blur', flush);
    window.addEventListener('beforeunload', flush);
    const offResume = onAutosaveResume(flush);
    return () => {
      window.removeEventListener('blur', flush);
      window.removeEventListener('beforeunload', flush);
      offResume();
    };
  }, [flush]);

  // アンマウント（＝選択レコードの切り替え）時にも未保存分を必ず送る。
  // 保存できるまでは登録所に残し、更新の前に確かめられるようにする。
  useEffect(() => {
    let off = () => {};
    off = registerUnsaved({
      id: `autosave-${id}`,
      isDirty: () => Object.keys(dirtyRef.current).length > 0 || savingRef.current > 0,
      save: async () => { await inflightRef.current; await commit(); },
      discard: () => {
        clearTimer();
        dirtyRef.current = {};
        setStatus({ state: 'idle' });
      },
    });
    return () => {
      const finish = () => { commit().then(off, () => {}); };
      if (!isAutosaveSuspended()) {
        finish();
        return;
      }
      const offResume = onAutosaveResume(() => { offResume(); finish(); });
    };
  }, [id, commit]);

  return { markDirty, flush, status, hasDirty, isDirty };
}
