import { create } from 'zustand';
import { titleFromFileName } from '../ocr/titles';
import { uid } from '../utils/id';
import { encodeWav } from './decode';
import { claimAudio, onOtherAudio } from './exclusive';
import { Blobs, SettingsStore, requestPersist } from '../db';
import { useSettings } from '../store/settings';
import { toast } from '../components/Toast';
import { formatBytes } from '../utils/time';

/**
 * 단순 연속 재생 플레이어 (HTML <audio>).
 * - 여러 곡을 순서대로 이어서 재생, 전체 반복
 * - iOS: 무음 스위치와 무관하게 재생, 잠금화면/백그라운드 재생, 잠금화면 컨트롤
 */
export interface Track {
  id: string;
  name: string;
  title: string;
  url: string;
  size: number;
  /** IndexedDB blobs 저장소 키 (목록 저장용) */
  blobKey: string;
  error?: boolean;
  /** 저장 한도보다 커서 기기에 저장하지 않은 곡 — 이번 실행 동안만 재생 */
  temp?: boolean;
  /** 추가한 시각 — 목록 순서를 바꿔도 '오래된 곡' 판단은 이 값으로 */
  addedAt?: number;
}

/** 저장 형식 */
interface SavedPlaylist {
  tracks: { id: string; name: string; title: string; size: number; blobKey: string; addedAt?: number }[];
  index: number;
  time: number;
}
const PL_KEY = 'playlist';

let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** 목록·현재 곡·재생 위치를 저장 (잦은 호출은 묶어서) */
function savePlaylist(delay = 400) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const { tracks, index, time } = useSimplePlayer.getState();
    const data: SavedPlaylist = {
      tracks: tracks.filter((t) => !t.temp).map(({ id, name, title, size, blobKey, addedAt }) => ({ id, name, title, size, blobKey, addedAt })),
      index,
      time,
    };
    SettingsStore.put(PL_KEY, data).catch(() => {});
  }, delay);
}

// 앱이 화면에서 사라질 때(홈으로 나가기·앱 전환·닫기) 대기 중인 저장을 바로 처리
if (typeof window !== 'undefined') {
  const flush = () => {
    if (useSimplePlayer.getState().tracks.length || saveTimer) savePlaylist(0);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
}

/** 재생 위치에서 이어 듣기 위한 대기 중인 탐색 */
let pendingSeek: number | null = null;
let restored = false;

interface S {
  tracks: Track[];
  index: number; // -1 = 없음
  playing: boolean;
  repeatAll: boolean;
  time: number;
  duration: number;
  saveError: string | null;
  addFiles: (files: File[], autoplay?: boolean) => void;
  playAt: (i: number) => void;
  toggle: () => void;
  next: (auto?: boolean) => void;
  prev: () => void;
  seek: (t: number) => void;
  remove: (id: string) => void;
  /** 목록 순서 변경 (지금 듣는 곡은 그대로 유지) */
  move: (from: number, to: number) => void;
  clear: () => void;
  setRepeat: (v: boolean) => void;
  /** 저장 한도에 맞춰 오래된 곡부터 정리. 지운 곡 수·용량 반환 */
  enforceLimit: (protectIds?: Set<string>) => { count: number; bytes: number };
}

let audio: HTMLAudioElement | null = null;
let silentUrl: string | null = null;

function el(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    let lastSaved = 0;
    audio.addEventListener('timeupdate', () => {
      useSimplePlayer.setState({ time: audio!.currentTime });
      if (Math.abs(audio!.currentTime - lastSaved) > 5) {
        lastSaved = audio!.currentTime;
        savePlaylist(0);
      }
    });
    audio.addEventListener('loadedmetadata', () => {
      if (pendingSeek != null && audio!.src !== silentUrl) {
        audio!.currentTime = Math.min(pendingSeek, audio!.duration || pendingSeek);
        useSimplePlayer.setState({ time: audio!.currentTime });
        pendingSeek = null;
      }
    });
    audio.addEventListener('durationchange', () => useSimplePlayer.setState({ duration: Number.isFinite(audio!.duration) ? audio!.duration : 0 }));
    audio.addEventListener('play', () => useSimplePlayer.setState({ playing: true }));
    audio.addEventListener('pause', () => {
      useSimplePlayer.setState({ playing: false });
      savePlaylist(0);
    });
    audio.addEventListener('ended', () => useSimplePlayer.getState().next(true));
    audio.addEventListener('error', () => {
      const s = useSimplePlayer.getState();
      const cur = s.tracks[s.index];
      if (!cur || !audio!.src || audio!.src === silentUrl) return;
      // 재생할 수 없는 파일은 표시하고 다음 곡으로
      useSimplePlayer.setState({ tracks: s.tracks.map((t) => (t.id === cur.id ? { ...t, error: true } : t)) });
      if (s.tracks.some((t) => !t.error && t.id !== cur.id)) s.next(true);
    });
    onOtherAudio('simple', () => audio?.pause());
  }
  return audio;
}

/**
 * iOS: 파일 선택 창을 여는 '탭' 안에서 미리 호출해 두면,
 * 파일을 고른 뒤(제스처 밖에서) 바로 재생할 수 있다.
 */
/** 이퀄라이저용: 지금 재생 위치 (초) — 상태 갱신보다 정밀 */
export function getSimpleAudioTime(): number {
  return audio && audio.src !== silentUrl ? audio.currentTime : 0;
}

export function primeSimpleAudio() {
  const a = el();
  if (useSimplePlayer.getState().playing) return;
  try {
    if (!silentUrl) silentUrl = URL.createObjectURL(encodeWav([new Float32Array(4410)], 44100));
    if (!a.src || a.src === silentUrl) {
      a.src = silentUrl;
      a.play().then(() => a.pause()).catch(() => {});
    }
  } catch {
    /* noop */
  }
}

function updateMediaSession(t: Track | undefined) {
  const ms = (navigator as any).mediaSession;
  if (!ms || !t) return;
  try {
    ms.metadata = new (window as any).MediaMetadata({
      title: t.title,
      artist: 'c.음악비교분석',
      album: '연속 듣기',
      artwork: [{ src: '/icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
    const s = useSimplePlayer.getState;
    ms.setActionHandler('play', () => s().toggle());
    ms.setActionHandler('pause', () => s().toggle());
    ms.setActionHandler('previoustrack', () => s().prev());
    ms.setActionHandler('nexttrack', () => s().next());
    ms.setActionHandler('seekto', (d: any) => d?.seekTime != null && s().seek(d.seekTime));
  } catch {
    /* noop */
  }
}

export const useSimplePlayer = create<S>((set, get) => ({
  tracks: [],
  index: -1,
  playing: false,
  repeatAll: (() => {
    try {
      return localStorage.getItem('cnation-mb:repeatAll') !== '0';
    } catch {
      return true;
    }
  })(),
  time: 0,
  duration: 0,
  saveError: null,

  addFiles: (files, autoplay = true) => {
    const add: Track[] = files.map((f, i) => ({
      id: uid('t_'),
      name: f.name,
      title: titleFromFileName(f.name),
      url: URL.createObjectURL(f),
      size: f.size,
      blobKey: uid('pl_'),
      addedAt: Date.now() + i,
    }));
    if (!add.length) return;
    // 선택된 곡이 없을 때만 새 곡으로 시작 (여러 곡을 연달아 추가해도 첫 곡 유지)
    const wasEmpty = get().index < 0;
    const start = get().tracks.length;
    set({ tracks: [...get().tracks, ...add] });
    if (autoplay && wasEmpty) get().playAt(start);

    // 저장 한도: 오래된 곡부터 정리, 그래도 넘치면 새 곡 일부는 '임시'(저장 안 함)
    const limit = limitBytes();
    if (limit > 0) {
      const ev = get().enforceLimit(new Set(add.map((t) => t.id)));
      let used = playlistBytes();
      const temps = new Set<string>();
      for (let i = add.length - 1; i >= 0 && used > limit; i--) {
        temps.add(add[i].id);
        used -= add[i].size;
      }
      if (temps.size) set({ tracks: get().tracks.map((t) => (temps.has(t.id) ? { ...t, temp: true } : t)) });
      if (ev.count || temps.size) {
        const msgs = [];
        if (ev.count) msgs.push(`저장 한도(${formatBytes(limit)})를 넘어 오래된 곡 ${ev.count}개(${formatBytes(ev.bytes)})를 목록에서 정리했어요`);
        if (temps.size) msgs.push(`${temps.size}곡은 한도보다 커서 이번 실행 동안만 재생돼요 (저장 안 됨)`);
        toast(msgs.join(' · '), 'info', 5000);
      }
    }
    // 파일을 기기 저장소(IndexedDB)에 보관 → 앱을 다시 열어도 목록 유지
    (async () => {
      await requestPersist();
      for (let i = 0; i < add.length; i++) {
        const cur = get().tracks.find((t) => t.id === add[i].id);
        if (!cur || cur.temp) continue; // 이미 지웠거나 임시 곡
        try {
          await Blobs.put(add[i].blobKey, files[i]);
        } catch (e) {
          useSimplePlayer.setState({ saveError: String((e as Error)?.message ?? e) });
          // 저장 못 한 곡은 이번 실행 동안만 재생 가능
        }
      }
      savePlaylist(0);
    })();
  },

  playAt: (i) => {
    const t = get().tracks[i];
    if (!t) return;
    const a = el();
    claimAudio('simple');
    pendingSeek = null;
    set({ index: i, time: 0, duration: 0 });
    savePlaylist();
    a.src = t.url;
    a.currentTime = 0;
    a.play().catch(() => set({ playing: false }));
    updateMediaSession(t);
  },

  toggle: () => {
    const a = el();
    const { index, tracks } = get();
    if (index < 0) {
      if (tracks.length) get().playAt(0);
      return;
    }
    if (a.paused) {
      claimAudio('simple');
      if (!a.src || a.src === silentUrl) {
        // 복원된 목록: 저장된 위치부터 이어서
        const t = tracks[index];
        const resumeAt = get().time;
        if (!t) return;
        a.src = t.url;
        pendingSeek = resumeAt > 1 ? resumeAt : null;
        a.play().catch(() => set({ playing: false }));
        updateMediaSession(t);
      } else a.play().catch(() => {});
    } else a.pause();
  },

  next: (auto = false) => {
    const { index, tracks, repeatAll } = get();
    if (!tracks.length) return;
    let i = index + 1;
    if (i >= tracks.length) {
      if (!repeatAll && auto) {
        // 마지막 곡이 끝남 → 처음으로 돌아가 멈춤
        set({ index: 0, time: 0 });
        el().src = tracks[0].url;
        return;
      }
      i = 0;
    }
    get().playAt(i);
  },

  prev: () => {
    const { index, tracks } = get();
    if (!tracks.length) return;
    // 3초 이상 들었으면 처음부터, 아니면 이전 곡
    if (el().currentTime > 3) return get().seek(0);
    get().playAt(index - 1 < 0 ? tracks.length - 1 : index - 1);
  },

  seek: (t) => {
    const a = el();
    a.currentTime = Math.max(0, Math.min(t, a.duration || t));
    set({ time: a.currentTime });
  },

  move: (from, to) => {
    const { tracks, index } = get();
    if (from === to || from < 0 || to < 0 || from >= tracks.length || to >= tracks.length) return;
    const curId = tracks[index]?.id;
    const arr = [...tracks];
    const [t] = arr.splice(from, 1);
    arr.splice(to, 0, t);
    set({ tracks: arr, index: curId ? arr.findIndex((x) => x.id === curId) : index });
    savePlaylist(0); // 순서 변경은 바로 저장 (곧바로 앱을 닫아도 유지)
  },

  remove: (id) => {
    const { tracks, index } = get();
    const i = tracks.findIndex((t) => t.id === id);
    if (i < 0) return;
    URL.revokeObjectURL(tracks[i].url);
    Blobs.delete(tracks[i].blobKey).catch(() => {});
    const rest = tracks.filter((t) => t.id !== id);
    if (i === index) {
      el().pause();
      set({ tracks: rest, index: -1, time: 0, duration: 0 });
      if (rest.length) get().playAt(Math.min(i, rest.length - 1));
    } else set({ tracks: rest, index: i < index ? index - 1 : index });
    savePlaylist();
  },

  clear: () => {
    const a = el();
    a.pause();
    a.removeAttribute('src');
    a.load();
    for (const t of get().tracks) {
      URL.revokeObjectURL(t.url);
      Blobs.delete(t.blobKey).catch(() => {});
    }
    pendingSeek = null;
    set({ tracks: [], index: -1, playing: false, time: 0, duration: 0 });
    savePlaylist(0);
  },

  setRepeat: (v) => {
    try {
      localStorage.setItem('cnation-mb:repeatAll', v ? '1' : '0');
    } catch {
      /* noop */
    }
    set({ repeatAll: v });
  },

  enforceLimit: (protectIds = new Set()) => {
    const limit = limitBytes();
    let count = 0;
    let bytes = 0;
    if (limit <= 0) return { count, bytes };
    // 추가한 시각이 가장 이른 곡부터 (목록 순서를 바꿔도 동일), 지금 듣는 곡·방금 추가한 곡은 제외
    for (;;) {
      if (playlistBytes() <= limit) break;
      const { tracks, index } = get();
      // 목록 순서와 무관하게 가장 먼저 추가한 곡 (addedAt 없으면 목록 순서)
      let victim: Track | undefined;
      let best = Infinity;
      tracks.forEach((t, i) => {
        if (t.temp || i === index || protectIds.has(t.id)) return;
        const age = t.addedAt ?? i;
        if (age < best) {
          best = age;
          victim = t;
        }
      });
      if (!victim) break;
      count++;
      bytes += victim.size;
      get().remove(victim.id);
    }
    return { count, bytes };
  },
}));

/** 앱 시작 시: 저장된 연속 듣기 목록 복원 (자동 재생은 하지 않음 — 이어 듣기 위치 기억) */
export async function restorePlaylist() {
  if (restored) return;
  restored = true;
  try {
    const saved = await SettingsStore.get<SavedPlaylist>(PL_KEY);
    if (!saved?.tracks?.length || useSimplePlayer.getState().tracks.length) return;
    const tracks: Track[] = [];
    for (const t of saved.tracks) {
      const blob = await Blobs.get(t.blobKey);
      if (!blob) continue; // 저장소에서 지워진 곡은 건너뜀
      tracks.push({ ...t, url: URL.createObjectURL(blob) });
    }
    if (!tracks.length) return;
    const index = Math.max(0, Math.min(tracks.length - 1, tracks.findIndex((t) => t.id === saved.tracks[saved.index]?.id)));
    useSimplePlayer.setState({ tracks, index, time: saved.index >= 0 ? saved.time || 0 : 0, duration: 0 });
    // 메타데이터만 미리 읽어 길이·이어 듣기 위치를 바로 표시 (자동 재생 없음)
    const time = saved.index >= 0 ? saved.time || 0 : 0;
    const au = el();
    pendingSeek = time > 1 ? time : null;
    au.preload = 'metadata';
    au.src = tracks[index].url;
    updateMediaSession(tracks[index]);
  } catch {
    /* noop */
  }
}

/** 기기에 저장된 연속 듣기 목록 용량 (임시 곡 제외) */
export function playlistBytes(): number {
  return useSimplePlayer.getState().tracks.reduce((a, t) => a + (t.temp ? 0 : t.size), 0);
}

/** 저장 한도 (바이트). 0 = 무제한 */
export function limitBytes(): number {
  const mb = useSettings.getState().settings.playlistLimitMB ?? 0;
  return mb > 0 ? mb * 1024 * 1024 : 0;
}

/** 지금 목록이 참조하는 저장 파일 키 (자동 정리 시 보호) */
export function playlistBlobKeys(): string[] {
  return useSimplePlayer.getState().tracks.filter((t) => !t.temp).map((t) => t.blobKey);
}

/** 재생 가능한 오디오 파일만 (영상 제외) */
export const AUDIO_ACCEPT = 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.flac,.webm,.opus';
export function isAudioFile(f: File): boolean {
  if (/^video\//.test(f.type) || /\.(mp4|mov|m4v|avi|mkv)$/i.test(f.name)) return false;
  return /^audio\//.test(f.type) || /\.(mp3|wav|m4a|aac|ogg|oga|flac|webm|opus)$/i.test(f.name);
}
