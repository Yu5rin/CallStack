import { useEffect, useRef, useState } from 'react';
import { RefreshCw, FolderOpen } from 'lucide-react';
import type { UpdateStatusInfo } from '../../shared/types';
import { Switch } from '../components/settings/Switch';
import { bumpEditVersion, registerUnsaved } from '../utils/unsavedEdits';
import { useUpdates } from './UpdateProvider';

/** 設定画面の「更新」欄の各行。 */
const buttonClass =
  'rounded-md border border-rule bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-paper disabled:opacity-50';

function useUpdateStatus(dep?: unknown): UpdateStatusInfo | null {
  const [status, setStatus] = useState<UpdateStatusInfo | null>(null);
  useEffect(() => {
    window.api.update.status().then(setStatus).catch(() => {});
  }, [dep]);
  return status;
}

export function CurrentVersionRow() {
  const status = useUpdateStatus();
  return (
    <div className="w-full space-y-1">
      <span className="font-mono text-sm text-ink">CallStack v{status?.current ?? '…'}</span>
      {status?.sourceManaged && (
        <p className="text-xs text-pending">
          確認先は管理者の設定（CallStack.update.json）で決められています：{status.source || 'GitHub のリリース'}
        </p>
      )}
      {status?.startupManaged && (
        <p className="text-xs text-pending">起動時の確認は管理者の設定（CallStack.update.json）で決められています。</p>
      )}
      {status?.disabled && <p className="text-xs text-pending">{status.disabled}</p>}
    </div>
  );
}

export function CheckOnStartupRow({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const status = useUpdateStatus(checked);
  const managed = !!status && (status.startupManaged || !!status.disabled);
  return (
    <Switch id="swCheckOnStartup" checked={managed ? status.checkOnStartup : checked} disabled={managed} onChange={onChange} />
  );
}

/** 確認先の入力。確定（Enter・欄を離れる）でメインが検査し、誤りはその場に出して保存しない。 */
export function UpdateSourceRow({ value, onSave }: { value: string; onSave: (v: string) => Promise<void> }) {
  const status = useUpdateStatus(value);
  const [text, setText] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const valueRef = useRef(value);
  valueRef.current = value;
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const disabled = !status || status.sourceManaged || !!status.disabled;

  useEffect(() => setText(value), [value]);

  const commit = useRef(async () => {
    setError(null);
    if (textRef.current.trim() === valueRef.current) return;
    try {
      await saveRef.current(textRef.current.trim());
    } catch (err) {
      const message = (err as Error).message.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '');
      setError(message);
      throw new Error(message);
    }
  }).current;

  useEffect(() => registerUnsaved({
    id: 'update-source',
    isDirty: () => textRef.current.trim() !== valueRef.current,
    save: commit,
    discard: () => { setText(valueRef.current); setError(null); },
  }), [commit]);

  return (
    <div className="w-full">
      <input
        id="updateSource"
        type="text"
        value={disabled && status ? status.source : text}
        disabled={disabled}
        spellCheck={false}
        placeholder="空欄で GitHub のリリース"
        onChange={(e) => { setText(e.target.value); bumpEditVersion(); }}
        onBlur={() => void commit().catch(() => {})}
        onKeyDown={(e) => { if (e.key === 'Enter') void commit().catch(() => {}); }}
        aria-invalid={!!error}
        className="w-full rounded-md border border-rule bg-surface px-3 py-2 text-sm text-ink disabled:text-ink-mute"
      />
      {error && <p role="alert" className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
}

export function UpdateActionsRow() {
  const status = useUpdateStatus();
  const { checkForUpdates } = useUpdates();
  return (
    <div className="flex flex-wrap gap-2">
      <button onClick={() => void checkForUpdates(true)} disabled={!!status?.disabled} className={buttonClass}>
        <RefreshCw size={12} className="mr-1 inline align-[-1px]" />今すぐ確認
      </button>
      <button onClick={() => void window.api.app.openPath('logs')} className={buttonClass}>
        <FolderOpen size={12} className="mr-1 inline align-[-1px]" />ログのフォルダを開く
      </button>
    </div>
  );
}
