import { useRef, useState } from 'react';
import { useSimplePlayer } from '../audio/simplePlayer';

/**
 * 연속 듣기 재생 목록
 * - 기본: 곡을 탭하면 재생, ✕로 삭제
 * - 순서 변경 모드: ≡ 손잡이를 끌어서 옮기기 + ↑↓ 버튼
 * - 전체 지우기: 한 번 더 확인
 */
export function PlaylistList() {
  const p = useSimplePlayer();
  const [editing, setEditing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  if (!p.tracks.length) return null;

  // 끌어서 옮기기: 손가락이 이웃 줄의 가운데를 넘으면 한 칸씩 이동
  const onHandleDown = (e: React.PointerEvent, id: string) => {
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDragId(id);
  };
  const onHandleMove = (e: React.PointerEvent) => {
    if (!dragId || !listRef.current) return;
    const rows = Array.from(listRef.current.children) as HTMLElement[];
    const from = useSimplePlayer.getState().tracks.findIndex((t) => t.id === dragId);
    if (from < 0) return;
    const y = e.clientY;
    let to = from;
    const prev = rows[from - 1]?.getBoundingClientRect();
    const next = rows[from + 1]?.getBoundingClientRect();
    if (prev && y < prev.top + prev.height / 2) to = from - 1;
    else if (next && y > next.top + next.height / 2) to = from + 1;
    if (to !== from) p.move(from, to);
  };
  const onHandleUp = () => setDragId(null);

  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <span className="flex-1 text-sm font-semibold text-slate-300">재생 목록 {p.tracks.length}곡</span>
        <button
          className={`btn h-9 min-h-0 px-3 text-sm ${editing ? 'bg-accent text-white' : 'bg-panel2 text-slate-300'}`}
          aria-pressed={editing}
          onClick={() => {
            setEditing(!editing);
            setConfirmClear(false);
          }}
        >
          {editing ? '✓ 완료' : '↕ 순서 변경'}
        </button>
        {!editing && (
          <button className="btn h-9 min-h-0 bg-red-500/15 px-3 text-sm text-red-300" onClick={() => setConfirmClear(true)}>
            🗑 전체 지우기
          </button>
        )}
      </div>

      {confirmClear && (
        <div className="mb-2 flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm">
          <span className="flex-1 text-red-200">목록의 {p.tracks.length}곡을 모두 지울까요? 기기에 저장된 파일도 함께 지워져요.</span>
          <button className="btn h-9 min-h-0 bg-panel2 px-3 text-sm" onClick={() => setConfirmClear(false)}>
            취소
          </button>
          <button
            className="btn h-9 min-h-0 bg-red-500 px-3 text-sm font-semibold text-white"
            onClick={() => {
              p.clear();
              setConfirmClear(false);
            }}
          >
            지우기
          </button>
        </div>
      )}

      {editing && <p className="mb-2 text-xs text-slate-400">≡ 손잡이를 위아래로 끌거나 ↑↓를 눌러 순서를 바꾸세요. 바꾼 순서는 자동 저장돼요.</p>}

      <ul ref={listRef} className="space-y-1.5">
        {p.tracks.map((t, i) => {
          const on = i === p.index;
          const dragging = dragId === t.id;
          return (
            <li
              key={t.id}
              className={`flex items-center gap-2 rounded-xl border px-3 transition-colors ${
                dragging ? 'border-accent2 bg-accent2/15 shadow-lg' : on ? 'border-accent/60 bg-accent/10' : 'border-line bg-panel'
              }`}
            >
              {editing && (
                <span
                  role="button"
                  aria-label={`${t.title} 끌어서 순서 바꾸기`}
                  className="flex h-12 w-8 shrink-0 cursor-grab touch-none select-none items-center justify-center text-xl text-slate-400"
                  onPointerDown={(e) => onHandleDown(e, t.id)}
                  onPointerMove={onHandleMove}
                  onPointerUp={onHandleUp}
                  onPointerCancel={onHandleUp}
                >
                  ≡
                </span>
              )}
              <button
                className="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 text-left"
                onClick={() => !editing && p.playAt(i)}
                tabIndex={editing ? -1 : 0}
              >
                <span className={`w-6 text-center text-sm ${on ? 'text-accent2' : 'text-slate-500'}`}>{on && p.playing ? '♪' : i + 1}</span>
                <span className={`min-w-0 flex-1 truncate ${on ? 'font-semibold' : ''} ${t.error ? 'text-red-300 line-through' : ''}`}>{t.title}</span>
                {t.error && <span className="text-xs text-red-300">재생 불가</span>}
                {t.temp && <span className="chip bg-amber-500/20 text-amber-300">임시</span>}
              </button>
              {editing ? (
                <span className="flex shrink-0">
                  <button className="btn h-10 min-h-0 w-9 min-w-0 p-0 text-slate-300" aria-label={`${t.title} 위로`} disabled={i === 0} onClick={() => p.move(i, i - 1)}>
                    ↑
                  </button>
                  <button
                    className="btn h-10 min-h-0 w-9 min-w-0 p-0 text-slate-300"
                    aria-label={`${t.title} 아래로`}
                    disabled={i === p.tracks.length - 1}
                    onClick={() => p.move(i, i + 1)}
                  >
                    ↓
                  </button>
                </span>
              ) : (
                <button className="btn h-10 min-h-0 w-10 min-w-0 p-0 text-slate-500" aria-label={`${t.title} 삭제`} onClick={() => p.remove(t.id)}>
                  ✕
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
