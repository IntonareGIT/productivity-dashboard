/**
 * The voice that reads a note, kept alive outside any view.
 *
 * Listen used to own its speech queue inside `<NotesListen/>`, which meant the
 * queue lived and died with whatever was showing the note. Closing the split
 * view, or moving to another tab, unmounted that control and the note went
 * silent in the middle of a sentence — exactly the thing Omar asked to fix
 * ("the listen in split screen stops when I exit the split screen").
 *
 * So the queue, the current sentence and the engine calls now live here, in a
 * module singleton that outlives every component. Views subscribe to it:
 *
 *  - `<NotesListen/>` is the transport beside a note (start, pause, jump,
 *    speed), and it highlights the sentence being read in ITS copy of the note.
 *  - `<ListenPlayer/>` in the top bar is the small always-there control, shown
 *    whenever something is playing or paused.
 *
 * Only one note is ever read: starting a second session replaces the first, so
 * two notes can never talk over each other. Ranges (where a sentence sits in
 * the DOM) are deliberately NOT kept here — they belong to a rendered copy of
 * the note, and go stale the moment that copy unmounts. The engine keeps words.
 *
 * Two engine quirks still shape the implementation, as they did before:
 *
 *  - Desktop Chrome cuts a long utterance off after about fifteen seconds with
 *    Google's network voices, silently. Speaking one sentence at a time is the
 *    robust fix, and it is also what makes the highlight and the jumps exact.
 *  - Android's `pause()` is unreliable, so pausing there stops the queue and
 *    remembers the sentence to resume from.
 */
import { useSyncExternalStore } from 'react';

export type ListenStatus = 'idle' | 'playing' | 'paused';

/** One utterance's worth of words, plus the spacing the reader wants. */
export interface ListenChunk {
  text: string;
  /** A heading, so the reader can leave a slightly longer gap before it. */
  heading?: boolean;
  /** Milliseconds to wait after this chunk: long enough to look at a formula. */
  pauseAfter?: number;
  /** Paragraph number, for the paragraph jumps. */
  block?: number;
}

export interface ListenState {
  status: ListenStatus;
  /** The sentence being spoken (or the one Resume will speak). */
  index: number;
  chunks: ListenChunk[];
  /** Which note this session belongs to, so a view can recognise its own. */
  key: string;
  /** What is being read, for the top-bar player. */
  title: string;
  /** Where it came from, e.g. "Notes". */
  source: string;
  rate: number;
}

/** Reading speeds, slow to fast. 1 is the engine's natural pace. */
export const LISTEN_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

const RATE_KEY = 'notes-listen-rate';

function readRate(): number {
  try {
    const stored = Number(window.localStorage.getItem(RATE_KEY));
    return LISTEN_RATES.includes(stored as (typeof LISTEN_RATES)[number]) ? stored : 1;
  } catch {
    return 1;
  }
}

function storeRate(rate: number): void {
  try {
    window.localStorage.setItem(RATE_KEY, String(rate));
  } catch {
    // Private mode or a full quota: the speed just is not remembered.
  }
}

const IDLE: ListenState = {
  status: 'idle',
  index: 0,
  chunks: [],
  key: '',
  title: '',
  source: '',
  rate: 1,
};

let state: ListenState = { ...IDLE, rate: typeof window === 'undefined' ? 1 : readRate() };

const listeners = new Set<() => void>();

function emit(patch: Partial<ListenState>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

/** Subscribe to the player's state. Used by every view that shows it. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getState(): ListenState {
  return state;
}

/** The player's state as a React value; re-renders only when it changes. */
export function useListenState(): ListenState {
  return useSyncExternalStore(subscribe, getState, getState);
}

export function isSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

const isAndroid = (): boolean =>
  typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

/* ------------------------------------------------------------------ voice */

/**
 * Voice names that read notes well, best first.
 *
 * Chosen by name because the API exposes nothing better: a voice has a name, a
 * language and a local/online flag, and no quality score. These are the good
 * defaults shipped by each platform, and any English voice is a fine fallback.
 */
const VOICE_PREFERENCE = [
  /google us english/i,
  /microsoft (aria|jenny|ava|emma|andrew|guy|sonia).*natural/i,
  /samantha/i,
  /^alex$/i,
  /^daniel$/i,
  /google uk english/i,
];

function pickEnglishVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const english = voices.filter((v) => /^en([-_]|$)/i.test(v.lang));
  if (!english.length) return null;
  for (const pattern of VOICE_PREFERENCE) {
    const hit = english.find((v) => pattern.test(v.name));
    if (hit) return hit;
  }
  // Prefer a voice that works offline, so reading does not depend on a network.
  return english.find((v) => v.localService) ?? english[0];
}

let voice: SpeechSynthesisVoice | null = null;
let watchingVoices = false;

/**
 * Learn which voice to use, once, the first time anything is read.
 *
 * The voice list arrives late in Chrome, so this also listens for
 * `voiceschanged` and re-checks shortly afterwards. It is installed only when a
 * session starts, so a page that never uses Listen pays nothing for it.
 */
function ensureVoiceWatch(): void {
  if (watchingVoices || !isSupported()) return;
  watchingVoices = true;
  const synth = window.speechSynthesis;
  const load = () => {
    const picked = pickEnglishVoice(synth.getVoices());
    if (picked) voice = picked;
  };
  load();
  if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', load);
  else synth.onvoiceschanged = load;
  // Chrome can fill the list after `voiceschanged` has already been missed.
  window.setTimeout(load, 1500);
}

/* ------------------------------------------------------------------ queue */

/** Bumped on every stop/restart; stale callbacks compare against it. */
let run = 0;
/** The "look at the screen" gap between two sentences. */
let pauseTimer = 0;

function clearPauseTimer(): void {
  if (pauseTimer) {
    window.clearTimeout(pauseTimer);
    pauseTimer = 0;
  }
}

function idle(): void {
  emit({ status: 'idle', index: 0, chunks: [], key: '', title: '', source: '' });
}

/** Speak sentence `at`, then the next one, until the note runs out. */
function speakFrom(at: number): void {
  if (!isSupported()) return;
  const synth = window.speechSynthesis;
  const list = state.chunks;
  if (at >= list.length) {
    run += 1;
    clearPauseTimer();
    idle();
    return;
  }

  const chunk = list[at];
  const utterance = new SpeechSynthesisUtterance(chunk.text);
  utterance.rate = state.rate;
  utterance.pitch = 1;
  // A voice object can go stale (the engine restarts, or the OS drops the voice
  // after sleep) and assigning one then throws. Falling back to the language
  // keeps the note readable instead of ending the read at sentence 1.
  try {
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = 'en-US';
    }
  } catch {
    utterance.lang = 'en-US';
  }

  const mine = run;
  const advance = () => {
    if (mine !== run) return; // a newer run owns the queue
    emit({ index: at + 1 });
    // A cue tells the listener to look at the screen, so leave a moment to do
    // it before the next sentence starts.
    const wait = chunk.pauseAfter ?? 0;
    if (wait > 0) {
      clearPauseTimer();
      pauseTimer = window.setTimeout(() => {
        pauseTimer = 0;
        if (mine === run) speakFrom(at + 1);
      }, wait);
    } else {
      speakFrom(at + 1);
    }
  };
  utterance.onend = advance;
  utterance.onerror = (event) => {
    if (mine !== run) return;
    // 'interrupted'/'canceled' are our own stop/restart, not a failure.
    if (event.error === 'interrupted' || event.error === 'canceled') return;
    advance();
  };

  emit({ status: 'playing', index: at });
  synth.speak(utterance);
}

/* ------------------------------------------------------------- the player */

export interface StartOptions {
  /** Which note this is, so a view can tell whether it owns the session. */
  key: string;
  /** Shown in the top bar. */
  title?: string;
  /** Where it came from, e.g. "Notes". */
  source?: string;
  chunks: ListenChunk[];
  /** Sentence to start at, for "start from my selection". */
  at?: number;
}

/**
 * Start reading `chunks`, replacing whatever was being read.
 *
 * Safe to call from a component that is about to unmount: nothing here holds a
 * reference to the view, so closing the pane it started in cannot stop it.
 */
export function startSession(options: StartOptions): void {
  if (!isSupported() || !options.chunks.length) return;
  ensureVoiceWatch();
  run += 1;
  clearPauseTimer();
  window.speechSynthesis.cancel();
  const at = Math.max(0, Math.min(options.at ?? 0, options.chunks.length - 1));
  emit({
    status: 'playing',
    index: at,
    chunks: options.chunks.map((chunk) => ({
      text: chunk.text,
      heading: chunk.heading,
      pauseAfter: chunk.pauseAfter,
      block: chunk.block,
    })),
    key: options.key,
    title: options.title ?? '',
    source: options.source ?? '',
  });
  speakFrom(at);
}

export function pause(): void {
  if (state.status !== 'playing') return;
  clearPauseTimer();
  if (isAndroid()) {
    // Android ignores pause() often enough that stopping is the honest move.
    run += 1;
    window.speechSynthesis.cancel();
  } else {
    window.speechSynthesis.pause();
  }
  emit({ status: 'paused' });
}

export function resume(): void {
  if (state.status !== 'paused') return;
  const synth = window.speechSynthesis;
  // Nothing is loaded in the engine when the pause landed in the gap after a
  // formula cue, so restart the sentence rather than resume silence.
  if (!isAndroid() && (synth.speaking || synth.pending)) {
    synth.resume();
    emit({ status: 'playing' });
    return;
  }
  emit({ status: 'playing' });
  speakFrom(state.index);
}

export function toggle(): void {
  if (state.status === 'playing') pause();
  else if (state.status === 'paused') resume();
}

/** Stop reading and clear the session, so the top-bar player goes away. */
export function stop(): void {
  run += 1;
  clearPauseTimer();
  if (isSupported()) window.speechSynthesis.cancel();
  idle();
}

/** Stop only if the session belongs to `key` (a note that was just edited). */
export function stopIfOwnedBy(key: string): void {
  if (state.status !== 'idle' && state.key === key) stop();
}

/** Move the reading position, and the voice with it if it is running. */
export function seek(target: number): void {
  const list = state.chunks;
  if (!list.length) return;
  const at = Math.max(0, Math.min(target, list.length - 1));
  if (state.status === 'playing') {
    run += 1;
    clearPauseTimer();
    window.speechSynthesis.cancel();
    emit({ index: at });
    speakFrom(at);
    return;
  }
  emit({ index: at });
}

export function setRate(next: number): void {
  if (!LISTEN_RATES.includes(next as (typeof LISTEN_RATES)[number])) return;
  storeRate(next);
  emit({ rate: next });
  // A running utterance keeps the speed it started with, so restart the current
  // sentence at the new pace instead of waiting for the next one.
  if (state.status === 'playing') {
    run += 1;
    clearPauseTimer();
    window.speechSynthesis.cancel();
    speakFrom(state.index);
  }
}

/** Whether `key` is the note the player is currently reading. */
export function ownsSession(key: string): boolean {
  return state.status !== 'idle' && state.key === key;
}

/** The sentence being read, for the top-bar player. */
export function currentChunk(): ListenChunk | undefined {
  return state.chunks[Math.min(state.index, state.chunks.length - 1)];
}

/** Test seam: forget the cached voice (used by the browser checks). */
export function __resetVoiceForTests(): void {
  voice = null;
}
