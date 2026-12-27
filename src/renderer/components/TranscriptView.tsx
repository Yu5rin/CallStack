import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Pencil, X, LocateFixed, UserRound } from 'lucide-react';
import { CallTranscript } from '../../shared/types';
import { speakerIds, speakerName } from '../../shared/speakers';
import { formatHMS } from '../utils/format';
import { bumpEditVersion, registerUnsaved } from '../utils/unsavedEdits';

interface Props {
  transcript: CallTranscript | undefined;
  onSeek?: (sec: number) => void;
  /** セグメントのテキスト修正（whisper の誤認識をその場で直す） */
  onEditSegment?: (index: number, text: string) => void | Promise<void>;
  /** 話者の改名。その記録の同じ話者すべてに効く。空文字で「話者N」に戻す */
  onRenameSpeaker?: (speaker: number, name: string) => void | Promise<void>;
  /** 1行だけ話者を変える */
  onChangeSpeaker?: (index: number, speaker: number) => void | Promise<void>;
  /** 改名の候補（参加者や連絡先） */
  nameSuggestions?: string[];
  /** 再生位置（秒）。指定すると該当セグメントをハイライトし自動追従する */
  currentSec?: number | null;
  /** ルート要素の追加クラス（min-h-0 flex-1 などレイアウト指定用） */
  className?: string;
}

/** 話者の名前の色。足りなければ繰り返す（見分けは名前で付く） */
const SPEAKER_COLORS = ['text-accent-ink', 'text-meeting', 'text-pending', 'text-ok'];

export function TranscriptView({
  transcript, onSeek, onEditSegment, onRenameSpeaker, onChangeSpeaker, nameSuggestions = [],
  currentSec = null, className = '',
}: Props) {
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  // 自動追従: ユーザーが自分でスクロールしたら解除し、ボタンで復帰できる（Teams 風）
  const [autoFollow, setAutoFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLDivElement | null>(null);
  const progScrollUntil = useRef(0);

  // 改名中の見出し（行の番号で持つ）と、話者を選び直している行
  const [rename, setRename] = useState<{ row: number; speaker: number; draft: string } | null>(null);
  const [pickIdx, setPickIdx] = useState<number | null>(null);

  const segments = transcript?.segments ?? [];
  const speakers = speakerIds(segments);
  const multi = speakers.length >= 2;

  // 文字起こしをやり直したら、直しかけは捨てる
  useEffect(() => {
    setRename(null);
    setPickIdx(null);
  }, [transcript?.createdAt]);

  const renameRef = useRef({ rename, transcript, onRenameSpeaker });
  renameRef.current = { rename, transcript, onRenameSpeaker };
  useEffect(() => registerUnsaved({
    id: 'transcript-speaker-name',
    isDirty: () => {
      const { rename: r, transcript: t } = renameRef.current;
      return !!r && r.draft.trim() !== (t?.speakerNames?.[String(r.speaker)] ?? '');
    },
    save: async () => {
      const { rename: r, onRenameSpeaker: save } = renameRef.current;
      if (r && save) await save(r.speaker, r.draft.trim());
      setRename(null);
    },
    discard: () => setRename(null),
  }), []);

  // 直しかけの行は、更新で再起動する前に確かめる
  const editRef = useRef({ editIdx, draft, segments, onEditSegment });
  editRef.current = { editIdx, draft, segments, onEditSegment };
  useEffect(() => registerUnsaved({
    id: 'transcript-line',
    isDirty: () => {
      const { editIdx: i, draft: d, segments: list } = editRef.current;
      return i !== null && !!d.trim() && d.trim() !== list[i]?.text;
    },
    save: async () => {
      const { editIdx: i, draft: d, onEditSegment: edit } = editRef.current;
      if (i !== null && edit) await edit(i, d.trim());
      setEditIdx(null);
    },
    discard: () => setEditIdx(null),
  }), []);

  /** 再生位置に対応するセグメント（開始時刻が currentSec 以下の最後の行） */
  const activeIdx = useMemo(() => {
    if (currentSec === null || segments.length === 0) return -1;
    let idx = -1;
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].start <= currentSec + 0.05) idx = i;
      else break;
    }
    return idx;
  }, [currentSec, segments]);

  // 追従スクロール（プログラム起因のスクロールはユーザー操作と区別する）
  useEffect(() => {
    if (!autoFollow || activeIdx < 0) return;
    const el = activeRef.current;
    if (!el) return;
    progScrollUntil.current = Date.now() + 600;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [activeIdx, autoFollow]);

  const handleScroll = () => {
    if (Date.now() < progScrollUntil.current) return;
    if (currentSec !== null && autoFollow) setAutoFollow(false);
  };

  const returnToPlayhead = () => {
    setAutoFollow(true);
    const el = activeRef.current;
    if (el) {
      progScrollUntil.current = Date.now() + 600;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  if (!transcript) {
    return <div className={`text-sm text-ink-mute ${className}`}>文字起こしはまだありません</div>;
  }

  const startEdit = (i: number, text: string) => {
    setEditIdx(i);
    setDraft(text);
  };
  const commitRename = () => {
    if (rename && onRenameSpeaker && rename.draft.trim() !== (transcript.speakerNames?.[String(rename.speaker)] ?? '')) {
      void onRenameSpeaker(rename.speaker, rename.draft.trim());
    }
    setRename(null);
  };
  const colorOf = (speaker: number) => SPEAKER_COLORS[speakers.indexOf(speaker) % SPEAKER_COLORS.length];
  const commitEdit = () => {
    if (editIdx !== null && onEditSegment) {
      const text = draft.trim();
      if (text) onEditSegment(editIdx, text);
    }
    setEditIdx(null);
  };

  return (
    <div className={`relative flex min-h-0 flex-col ${className}`}>
      <div className="flex-none pb-2 text-xs text-ink-mute">
        モデル: {transcript.model} / 言語: {transcript.language || '自動'} / 生成: {new Date(transcript.createdAt).toLocaleString()}
        {onEditSegment && segments.length > 0 && (
          <span className="ml-2 text-ink-mute">— 各行の鉛筆アイコンで誤認識を修正できます</span>
        )}
        {multi && onRenameSpeaker && <span className="ml-2">— 話者の名前を押すと改名できます</span>}
        {transcript.speakerNote && <div className="mt-1">{transcript.speakerNote}</div>}
      </div>
      {segments.length > 0 ? (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto rounded-md border border-rule bg-paper p-3 text-sm"
        >
          {segments.map((s, i) => {
            const isActive = i === activeIdx;
            // 同じ話者が続く行では、名前を繰り返さない
            const heading = multi && s.speaker !== undefined && s.speaker !== segments[i - 1]?.speaker
              ? s.speaker
              : null;
            return (
              <Fragment key={i}>
              {heading !== null && (
                <div className={`px-1.5 pb-0.5 text-xs font-medium ${i > 0 ? 'mt-2' : ''}`}>
                  {rename?.row === i ? (
                    <span className="flex flex-wrap items-center gap-1.5">
                      <input
                        autoFocus
                        value={rename.draft}
                        onChange={(e) => { setRename({ ...rename, draft: e.target.value }); bumpEditVersion(); }}
                        onKeyDown={(e) => {
                          // 日本語入力の確定の Enter では保存しない
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commitRename(); }
                          if (e.key === 'Escape') setRename(null);
                        }}
                        list="transcript-speaker-suggestions"
                        placeholder={`話者${heading}`}
                        aria-label="話者の名前"
                        className="w-48 rounded border border-accent/40 bg-surface px-2 py-0.5 text-sm font-normal text-ink"
                      />
                      <button
                        onClick={commitRename}
                        className="rounded bg-accent px-2 py-0.5 text-xs font-medium text-on-accent hover:bg-accent/90"
                        title="保存 (Enter)"
                      >
                        保存
                      </button>
                      <button
                        onClick={() => setRename(null)}
                        className="rounded px-1.5 py-0.5 text-xs text-ink-mute hover:bg-surface"
                        title="キャンセル (Esc)"
                      >
                        <X size={12} />
                      </button>
                      <span className="font-normal text-ink-mute">同じ話者のすべての行に反映します。空にすると「話者{heading}」に戻ります</span>
                    </span>
                  ) : onRenameSpeaker ? (
                    <button
                      onClick={() => setRename({ row: i, speaker: heading, draft: transcript.speakerNames?.[String(heading)] ?? '' })}
                      className={`max-w-full break-all rounded text-left hover:underline ${colorOf(heading)}`}
                      title="話者の名前を変える"
                    >
                      {speakerName(transcript, heading)}
                    </button>
                  ) : (
                    <span className={`break-all ${colorOf(heading)}`}>{speakerName(transcript, heading)}</span>
                  )}
                </div>
              )}
              <div
                ref={isActive ? activeRef : undefined}
                className={`group flex gap-3 rounded px-1.5 py-1 transition-colors ${
                  isActive
                    ? 'bg-accent-soft ring-1 ring-accent/40'
                    : 'hover:bg-accent-soft'
                }`}
              >
                <button
                  onClick={() => onSeek?.(s.start)}
                  className={`shrink-0 cursor-pointer font-mono text-xs tabular-nums ${
                    isActive
                      ? 'font-medium text-accent-ink'
                      : 'text-ink-mute hover:text-accent-ink'
                  }`}
                  title="クリックで該当位置を再生"
                >
                  {formatHMS(Math.floor(s.start))}
                </button>
                {editIdx === i ? (
                  <span className="flex min-w-0 flex-1 items-start gap-1.5">
                    <textarea
                      autoFocus
                      value={draft}
                      onChange={(e) => { setDraft(e.target.value); bumpEditVersion(); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); }
                        if (e.key === 'Escape') setEditIdx(null);
                      }}
                      rows={Math.max(1, Math.ceil(draft.length / 60))}
                      className="min-w-0 flex-1 resize-y rounded border border-accent/40 bg-surface px-2 py-0.5 text-sm"
                    />
                    <button
                      onClick={commitEdit}
                      className="shrink-0 rounded bg-accent px-2 py-0.5 text-xs font-medium text-on-accent hover:bg-accent/90"
                      title="保存 (Enter)"
                    >
                      保存
                    </button>
                    <button
                      onClick={() => setEditIdx(null)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-xs text-ink-mute hover:bg-paper"
                      title="キャンセル (Esc)"
                    >
                      <X size={12} />
                    </button>
                  </span>
                ) : (
                  <>
                    <span
                      className="min-w-0 flex-1 cursor-pointer text-ink"
                      onClick={() => onSeek?.(s.start)}
                      title="クリックで該当位置を再生"
                    >
                      {s.text}
                    </span>
                    {multi && onChangeSpeaker && (
                      <button
                        onClick={() => setPickIdx(pickIdx === i ? null : i)}
                        className="shrink-0 rounded px-1 text-xs text-ink-mute opacity-0 hover:text-accent-ink focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
                        title="この行の話者を変える"
                        aria-label="この行の話者を変える"
                        aria-expanded={pickIdx === i}
                      >
                        <UserRound size={12} />
                      </button>
                    )}
                    {onEditSegment && (
                      <button
                        onClick={() => startEdit(i, s.text)}
                        className="invisible shrink-0 rounded px-1 text-xs text-ink-mute hover:text-accent-ink group-hover:visible"
                        title="このセグメントを修正"
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                  </>
                )}
              </div>
              {pickIdx === i && multi && onChangeSpeaker && (
                <div
                  role="group"
                  aria-label="この行の話者"
                  onKeyDown={(e) => { if (e.key === 'Escape') setPickIdx(null); }}
                  className="mb-1 ml-1.5 flex flex-wrap items-center gap-1.5 text-xs"
                >
                  <span className="text-ink-mute">この行の話者:</span>
                  {speakers.map((n) => (
                    <button
                      key={n}
                      autoFocus={n === (s.speaker ?? speakers[0])}
                      aria-pressed={n === s.speaker}
                      onClick={() => {
                        if (n !== s.speaker) void onChangeSpeaker(i, n);
                        setPickIdx(null);
                      }}
                      className={`max-w-full break-all rounded-md border px-2 py-0.5 ${
                        n === s.speaker ? 'border-accent bg-accent-soft' : 'border-rule bg-surface hover:bg-accent-soft'
                      } ${colorOf(n)}`}
                    >
                      {speakerName(transcript, n)}
                    </button>
                  ))}
                  <button
                    onClick={() => setPickIdx(null)}
                    className="rounded px-1.5 py-0.5 text-ink-mute hover:bg-surface"
                    title="閉じる (Esc)"
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              </Fragment>
            );
          })}
          <datalist id="transcript-speaker-suggestions">
            {nameSuggestions.map((n) => <option key={n} value={n} />)}
          </datalist>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-rule bg-paper p-3 text-sm text-ink whitespace-pre-wrap">
          {transcript.text || '（空）'}
        </div>
      )}

      {/* 追従から離れたとき、再生位置へ戻るボタン（Teams のトランスクリプト風） */}
      {!autoFollow && currentSec !== null && activeIdx >= 0 && (
        <button
          onClick={returnToPlayhead}
          className="absolute bottom-3 right-4 inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-on-accent shadow-lg hover:bg-accent/90"
          title="自動追従を再開して再生中の行へ戻る"
        >
          <LocateFixed size={13} />
          再生位置へ戻る
        </button>
      )}
    </div>
  );
}
