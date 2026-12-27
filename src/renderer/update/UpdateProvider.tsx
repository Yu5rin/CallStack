import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AppEvent, UpdateCheckResult } from '../../shared/types';
import { useToast } from '../components/Toast';
import {
  discardAllUnsaved, editVersion, hasUnsaved, resumeAutosave, saveAllUnsaved, suspendAutosave,
} from '../utils/unsavedEdits';
import { UpdateModal, primaryButton, secondaryButton } from './UpdateModal';

/** 更新の確認と入れ替えの画面側。設定画面とタイトルバーの帯が、同じ checkForUpdates を使う。 */
interface UpdateApi {
  checkForUpdates: (manual: boolean) => Promise<void>;
  /** 新しい版があるとわかっているとき（帯に出す） */
  available: UpdateCheckResult | null;
  /** ダウンロード中〜再起動 */
  installing: boolean;
}

const UpdateContext = createContext<UpdateApi | null>(null);

export function useUpdates(): UpdateApi {
  const ctx = useContext(UpdateContext);
  if (!ctx) throw new Error('useUpdates は UpdateProvider の内側で使用してください');
  return ctx;
}

type Dialog =
  | { kind: 'available'; result: UpdateCheckResult }
  | { kind: 'unsaved' }
  | { kind: 'installing' }
  | null;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function UpdateProvider({ children }: { children: React.ReactNode }) {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [available, setAvailable] = useState<UpdateCheckResult | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [progress, setProgress] = useState<{ received: number; total: number | null } | null>(null);
  const checking = useRef(false);
  /** 「今すぐ更新」などを押してから終わるまで。二度押しで install が重ならないようにする */
  const running = useRef(false);
  const [pending, setPending] = useState(false);
  const once = async (op: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    try {
      await op();
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  const showNotices = useCallback(() => {
    void window.api.update.notices().then((list) => {
      for (const n of list) {
        toastRef.current.show(n.message, n.kind, { sticky: n.kind === 'error' });
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const off = window.api.onEvent((e: AppEvent) => {
      if (e.type === 'update:available') setAvailable(e.result);
      else if (e.type === 'update:progress') setProgress({ received: e.received, total: e.total });
      else if (e.type === 'update:notice') showNotices();
      else if (e.type === 'update:discard') {
        discardAllUnsaved();
        window.api.update.discarded();
      }
    });
    showNotices();
    return off;
  }, [showNotices]);

  const checkForUpdates = useCallback(async (manual: boolean) => {
    if (checking.current) return;
    checking.current = true;
    const progressToast = manual ? toastRef.current.show('更新を確認しています…', 'info', { sticky: true }) : null;
    const say = (message: string, type: 'success' | 'error' | 'info') => {
      if (progressToast) progressToast.update(message, type, { sticky: type === 'error' });
    };
    try {
      const result = await window.api.update.check();
      setAvailable(result.status === 'available' ? result : null);
      if (result.status === 'available') {
        progressToast?.close();
        if (manual) setDialog({ kind: 'available', result });
      } else if (result.status === 'upToDate') {
        say(`最新の版です（${result.current}）`, 'success');
      } else if (result.status === 'error') {
        say(`更新を確認できませんでした：${result.reason ?? ''}`, 'error');
      } else {
        say(result.reason ?? '', 'info');
      }
    } catch (err) {
      say(`更新を確認できませんでした：${errorText(err)}`, 'error');
    } finally {
      checking.current = false;
    }
  }, []);

  const failed = (reason: string) => {
    resumeAutosave();
    setDialog(null);
    toastRef.current.show(`更新できませんでした：${reason}`, 'error', { sticky: true });
  };

  const install = async (discard: boolean) => {
    suspendAutosave();
    setProgress(null);
    setDialog({ kind: 'installing' });
    try {
      const r = await window.api.update.install(editVersion(), discard);
      if (!r.ok) failed(r.error ?? '不明なエラー');
      // 成功したらアプリが終了するので、小窓はそのままにする
    } catch (err) {
      failed(errorText(err));
    }
  };

  const updateNow = () => {
    if (running.current) return;
    if (hasUnsaved()) {
      // 尋ねている間に自動保存が働くと、「保存しない」を選べなくなる
      suspendAutosave();
      setDialog({ kind: 'unsaved' });
    } else void once(() => install(false));
  };

  const saveAndUpdate = async () => {
    try {
      await saveAllUnsaved();
      if (hasUnsaved()) throw new Error('保存していない編集が残っています');
    } catch (err) {
      failed(`保存できませんでした（${errorText(err)}）`);
      return;
    }
    await install(false);
  };

  const openPage = () => {
    setDialog(null);
    void window.api.update.openPage().then((r) => {
      if (!r.ok) toastRef.current.error(r.error ?? '配布元を開けません');
    });
  };

  const api = useMemo(
    () => ({ checkForUpdates, available, installing: dialog?.kind === 'installing' }),
    [checkForUpdates, available, dialog],
  );
  const close = () => setDialog(null);
  const cancelUnsaved = () => {
    if (running.current) return;
    resumeAutosave();
    setDialog(null);
  };
  const percent = progress?.total ? Math.min(100, Math.round((progress.received / progress.total) * 100)) : null;
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);

  return (
    <UpdateContext.Provider value={api}>
      {children}

      {dialog?.kind === 'available' && (
        <UpdateModal key="available" title="新しい版があります" onClose={close}>
          <p className="text-sm text-ink">いまの版：{dialog.result.current}　新しい版：{dialog.result.latest}</p>
          {dialog.result.notes && (
            <p className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap text-sm text-ink">{dialog.result.notes}</p>
          )}
          <p className="mt-3 text-sm text-ink-mute">
            {dialog.result.canInstall
              ? 'ダウンロードして照合（SHA256）してから入れ替え、CallStack を再起動します。設定やデータはそのまま残ります。'
              : dialog.result.reason}
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            {dialog.result.canInstall ? (
              <>
                <button onClick={updateNow} className={primaryButton}>今すぐ更新</button>
                <button onClick={close} className={secondaryButton}>あとで</button>
                <button onClick={openPage} className={secondaryButton}>配布元を開く</button>
              </>
            ) : (
              <>
                <button onClick={openPage} className={primaryButton}>配布元を開く</button>
                <button onClick={close} className={secondaryButton}>あとで</button>
              </>
            )}
          </div>
        </UpdateModal>
      )}

      {dialog?.kind === 'unsaved' && (
        <UpdateModal key="unsaved" title="保存していない変更があります" onClose={pending ? undefined : cancelUnsaved}>
          <p className="text-sm text-ink">更新すると CallStack が再起動します。変更を保存しますか？</p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button onClick={() => void once(saveAndUpdate)} disabled={pending} className={`${primaryButton} disabled:opacity-50`}>保存して更新</button>
            <button onClick={() => void once(() => install(true))} disabled={pending} className={`${secondaryButton} disabled:opacity-50`}>保存しない</button>
            <button onClick={cancelUnsaved} disabled={pending} className={`${secondaryButton} disabled:opacity-50`}>キャンセル</button>
          </div>
        </UpdateModal>
      )}

      {dialog?.kind === 'installing' && (
        <UpdateModal key="installing" title="更新しています">
          <p className="text-sm text-ink">ダウンロードと照合をしています。終わると CallStack が再起動します…</p>
          <progress
            className="mt-4 w-full accent-accent"
            aria-label="更新しています"
            {...(percent === null ? {} : { value: percent, max: 100 })}
          />
          {progress && (
            <p className="mt-1 text-xs text-ink-mute">
              {percent !== null && `${percent}%　`}
              {mb(progress.received)} MB{progress.total ? ` / ${mb(progress.total)} MB` : ''}
            </p>
          )}
        </UpdateModal>
      )}
    </UpdateContext.Provider>
  );
}
