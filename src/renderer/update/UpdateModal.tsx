import { ReactNode, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 更新の小窓。背景は inert、フォーカスは中に閉じ込め、閉じたら元へ戻す。
 * onClose を渡さないと、Esc・背景では閉じない（Alt+F4 はメイン側で止める）。
 */
export function UpdateModal({ title, onClose, children }: { title: string; onClose?: () => void; children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const box = boxRef.current!;
    const root = document.getElementById('root');
    const previous = document.activeElement as HTMLElement | null;
    if (root) root.inert = true;
    (box.querySelector<HTMLElement>(FOCUSABLE) ?? box).focus();

    // 一覧の Delete キーなど、画面全体のキー操作が裏で働かないようにする
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeRef.current?.();
        return;
      }
      if (e.key === 'Tab') {
        const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
        e.preventDefault();
        e.stopImmediatePropagation();
        if (items.length === 0) { box.focus(); return; }
        const at = items.indexOf(document.activeElement as HTMLElement);
        const next = at < 0 ? 0 : (at + (e.shiftKey ? items.length - 1 : 1)) % items.length;
        items[next].focus();
        return;
      }
      if (!box.contains(e.target as Node)) e.stopImmediatePropagation();
    };
    const stop = (e: Event) => e.stopPropagation();
    window.addEventListener('keydown', onWindowKey, true);
    box.addEventListener('keydown', stop);
    return () => {
      window.removeEventListener('keydown', onWindowKey, true);
      box.removeEventListener('keydown', stop);
      if (root) root.inert = false;
      previous?.focus?.();
    };
  }, []);

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-ink/40 p-4"
      // 背景を押してもフォーカスを外へ出さない
      onMouseDown={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
    >
      <div
        ref={boxRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="relative max-h-[92vh] w-[min(94vw,30rem)] overflow-auto rounded-lg bg-surface p-6 shadow-lg focus:outline-none"
      >
        <h3 className="mb-3 pr-8 text-lg font-medium text-ink">{title}</h3>
        {children}
        {onClose && (
          <button
            onClick={onClose}
            aria-label="閉じる"
            className="absolute right-3 top-3 rounded p-1 text-ink-mute hover:bg-paper"
          >
            ×
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

export const primaryButton =
  'rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent/90';
export const secondaryButton =
  'rounded-md border border-rule bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-paper';
