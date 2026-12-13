import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsDown, ChevronsUp, Crosshair, Pause, Play, RotateCcw, SkipBack, SkipForward, Square, Volume2 } from 'lucide-react';
import { notesToSpeech } from './notesSpeech';
import { chunksFromDom } from './notesDomChunks';
import {
  LISTEN_RATES, isSupported, seek as seekVoice, setRate as setVoiceRate, startSession,
  stop as stopVoice, stopIfOwnedBy, toggle as toggleVoice, useListenState,
} from './listenEngine';

/**
 * Read a note aloud with the voice the device already has.
 *
 * No service, no key, no download: the browser's own speech engine
 * (`speechSynthesis`) reads the note. Which voice that is depends on the device
 * — Apple's voices on iPhone and Mac, the Android speech engine on a phone,
 * Google's network voices in Chrome, Microsoft's natural voices in Edge — so
 * quality varies, and a device with no voices installed simply shows no button.
 *
 * This component is the TRANSPORT beside a note: it decides what to say and
 * where each sentence sits, then hands the queue to `listenEngine`, which owns
 * the voice. That split is what lets reading survive this control going away —
 * close the split view, switch tab, and the note keeps being read, with the
 * small player in the top bar taking over the controls.
 *
 * While it reads, the sentence being spoken is highlighted in the note itself
 * and kept in view, and the controls move by sentence or by paragraph, so a
 * note can be followed and re-heard without hunting for the place. The view
 * follows only while the reader leaves it alone: scroll the note yourself to
 * look at a figure and it stays where you put it until you press Follow.
 */

type Status = 'idle' | 'playing' | 'paused';

/** Name of the highlight in the CSS Custom Highlight registry. */
const HIGHLIGHT_NAME = 'notes-listen';

/**
 * Two Listen controls can be on screen at once (a note in the library and a
 * note in the split pane), and the stylesheet rule is a single
 * `::highlight(notes-listen)`. So they share one highlight name, and only the
 * instance that painted it last may clear it: otherwise a note going idle would
 * wipe the highlight off the note that is still being read.
 */
let highlightOwner: object | null = null;

const clearHighlight = (token: object) => {
  if (highlightOwner !== token) return;
  highlightOwner = null;
  highlightRegistry()?.delete(HIGHLIGHT_NAME);
};

interface ListenChunk {
  text: string;
  heading?: boolean;
  pauseAfter?: number;
  /** Paragraph number, for the paragraph jumps. */
  block?: number;
  /** The sentence's place in the rendered note. */
  range?: Range | null;
}

/**
 * A stable identity for a note, so the same note open in two places is ONE
 * reading session, and a view can tell whether the voice is reading its note.
 *
 * Built from the caller's `sessionKey` when it has one (the topic id). The
 * fallback uses the title rather than the text on purpose: editing a note must
 * not look like a different note, or the edit would leave the old reading
 * running.
 */
function noteKey(parts: { title?: string; source?: string }): string {
  const seed = `${parts.source ?? ''}\u0000${parts.title ?? ''}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `note:${(hash >>> 0).toString(36)}`;
}

/**
 * The box the note actually scrolls in.
 *
 * A note never scrolls the page: it scrolls inside its own card (in the Library
 * the body sits in a `max-h-[68vh] overflow-y-auto` box, in split view in the
 * pane body). Measuring against `window` and calling `scrollIntoView` scrolled
 * whichever ancestors happened to be scrollable, so following a sentence could
 * drag the whole page and jump by a whole paragraph. The reader's own box is
 * the only thing Listen may move.
 */
function scrollContainerOf(el: HTMLElement | null): HTMLElement | null {
  let node: HTMLElement | null = el;
  while (node) {
    const style = window.getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/** Share of the reading box kept clear at its top and bottom edges. */
const EDGE_PAD_RATIO = 0.08;
/** Share of the box kept in view below a sentence that had fallen off the bottom. */
const LEAD_ROOM_RATIO = 0.18;

/** Whether two ranges in the same note overlap, touching counted as overlap. */
function rangesIntersect(a: Range, b: Range): boolean {
  return a.isPointInRange(b.startContainer, b.startOffset)
    || a.isPointInRange(b.endContainer, b.endOffset)
    || b.isPointInRange(a.startContainer, a.startOffset);
}

/** The highlight registry, where the browser has one. */
function highlightRegistry(): { set: (name: string, h: unknown) => void; delete: (name: string) => void } | null {
  const css = (window as unknown as { CSS?: { highlights?: unknown } }).CSS;
  const registry = css?.highlights as { set: (n: string, h: unknown) => void; delete: (n: string) => void } | undefined;
  return registry ?? null;
}

export const NotesListen: React.FC<{
  /** Markdown note body. Always the source when `hasHtml` is false. */
  text?: string;
  /** Rich-text body from the editor. */
  html?: string;
  /** Whether `contentFormat` says the note is stored as HTML. */
  hasHtml?: boolean;
  /** The rendered note, so the sentence being read can be highlighted in it. */
  containerRef?: React.RefObject<HTMLElement | null>;
  className?: string;
  /** What the top-bar player calls this note. */
  title?: string;
  /** Where the note lives, e.g. "Notes". */
  source?: string;
  /** Stable identity of the note (its topic id), when the caller has one. */
  sessionKey?: string;
}> = ({ text = '', html, hasHtml = false, containerRef, className = '', title, source, sessionKey }) => {
  /** Sentences with their place in the rendered note, for highlight and jumps. */
  const [chunks, setChunks] = useState<ListenChunk[]>([]);
  /**
   * Whether Listen keeps the sentence it is reading in view.
   *
   * On by default, and switched off the moment the reader scrolls the note
   * himself: looking at a figure, or at another part of the note, must not be
   * undone at the next sentence. The transport then offers Follow to come back.
   */
  const [following, setFollowing] = useState(true);

  /** The one voice, shared with the top-bar player and every other view. */
  const session = useListenState();
  const key = useMemo(
    () => sessionKey ?? noteKey({ title, source }),
    [sessionKey, title, source],
  );
  /** Whether THIS note is the one being read (another note may be). */
  const mine = session.status !== 'idle' && session.key === key;
  const status: Status = mine ? session.status : 'idle';
  const index = mine ? session.index : 0;
  const total = mine ? session.chunks.length : chunks.length;
  const rate = session.rate;

  const supported = typeof window !== 'undefined' && isSupported();

  /**
   * Build the sentences from the note as it is RENDERED, so each one can be
   * highlighted where it sits. Falls back to the pure text pipeline if the note
   * is not in the page (it is rendered below this control, so this runs once the
   * DOM exists).
   */
  useEffect(() => {
    const root = containerRef?.current;
    const fromDom = root ? chunksFromDom(root) : [];
    setChunks(fromDom.length
      ? fromDom
      : notesToSpeech({ text, html, hasHtml }).map((chunk) => ({ ...chunk })));
  }, [text, html, hasHtml, containerRef]);

  /**
   * A different note (or an edit to this one) invalidates the queue.
   *
   * Not on mount, though: a pane opening beside a note that is already reading
   * must not silence it. The first computed signature is therefore recorded and
   * the second one only acts if it differs.
   */
  const signature = useMemo(() => chunks.map((chunk) => chunk.text).join('\u0000'), [chunks]);
  const lastSignature = useRef<string | null>(null);
  useEffect(() => {
    if (lastSignature.current === null || lastSignature.current === '') {
      lastSignature.current = signature;
      return;
    }
    if (lastSignature.current === signature) return;
    lastSignature.current = signature;
    stopIfOwnedBy(key);
  }, [signature, key]);

  /**
   * The last selection made inside this note.
   *
   * Pressing the Listen button collapses the selection in every browser (a click
   * on a button drops the range), so reading the live selection alone would
   * always start at the top. Watching `selectionchange` keeps the range the
   * reader actually highlighted, and start() uses it once.
   */
  const rememberedSelection = useRef<Range | null>(null);
  useEffect(() => {
    const root = containerRef?.current;
    if (!root) return;
    const remember = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
        rememberedSelection.current = range.cloneRange();
      }
    };
    document.addEventListener('selectionchange', remember);
    return () => document.removeEventListener('selectionchange', remember);
  }, [containerRef]);

  const selectionStart = useCallback((): number => {
    const root = containerRef?.current;
    const selection = window.getSelection();
    const live = selection && selection.rangeCount > 0 && !selection.isCollapsed
      ? selection.getRangeAt(0)
      : null;
    const remembered = rememberedSelection.current;
    const selected = live && root?.contains(live.startContainer)
      ? live
      : remembered && root?.contains(remembered.startContainer) && root.contains(remembered.endContainer)
        ? remembered
        : null;
    if (!root || !selected) return 0;
    const found = chunks.findIndex((chunk) => chunk.range && rangesIntersect(chunk.range, selected));
    // One shot: after starting from a selection, a later Listen starts at the top.
    rememberedSelection.current = null;
    return found >= 0 ? found : 0;
  }, [chunks, containerRef]);

  const start = useCallback(() => {
    if (!supported || chunks.length === 0) return;
    setFollowing(true);
    // Handing the queue to the engine, not to this component, is what lets the
    // voice carry on after this control unmounts.
    startSession({
      key,
      title: title ?? '',
      source: source ?? '',
      chunks,
      at: selectionStart(),
    });
  }, [chunks, key, selectionStart, source, supported, title]);

  /** Move the reading position, and the voice with it if it is running. */
  const seek = useCallback((target: number) => {
    if (!total) return;
    // An explicit jump is the reader asking to be taken there, so following
    // resumes even if he had scrolled away earlier.
    setFollowing(true);
    seekVoice(target);
  }, [total]);

  const jumpParagraph = useCallback((direction: 1 | -1) => {
    const list = chunks;
    const current = list[index]?.block ?? 0;
    if (direction === 1) {
      const next = list.findIndex((chunk, i) => i > index && (chunk.block ?? 0) > current);
      seek(next >= 0 ? next : list.length - 1);
      return;
    }
    let target = -1;
    for (let i = index - 1; i >= 0; i -= 1) {
      if ((list[i].block ?? 0) < current) { target = i; break; }
    }
    if (target < 0) {
      seek(0);
      return;
    }
    // Walk back to the first sentence of that paragraph.
    const block = list[target].block;
    while (target > 0 && (list[target - 1].block ?? 0) === block) target -= 1;
    seek(target);
  }, [chunks, index, seek]);

  // Leaving this view must not stop the voice — that is the whole point of the
  // engine living outside it. Only the highlight this instance painted is
  // cleared, because its ranges are about to become detached.
  const instanceToken = useRef({});
  useEffect(() => () => {
    clearHighlight(instanceToken.current);
  }, []);

  /**
   * Keep the highlight on the sentence being read.
   */
  useEffect(() => {
    const registry = highlightRegistry();
    if (!registry) return;
    const chunk = status === 'idle' ? null : chunks[index];
    const range = chunk?.range;
    const HighlightCtor = (window as unknown as { Highlight?: new (r: Range) => unknown }).Highlight;
    // A range from a copy of the note that has since unmounted is detached and
    // cannot be highlighted; the top-bar player carries the read instead.
    if (!range || !range.startContainer.isConnected || !HighlightCtor) {
      clearHighlight(instanceToken.current);
      return;
    }
    highlightOwner = instanceToken.current;
    registry.set(HIGHLIGHT_NAME, new HighlightCtor(range));
    return () => clearHighlight(instanceToken.current);
  }, [chunks, index, status]);

  /**
   * Bring the sentence being read into view, gently.
   *
   * A sentence already inside the reading band is left exactly where it is, so
   * the view does not move at the start of every sentence. When the view does
   * have to move it is by the smallest amount that puts the sentence back in
   * the band, with a little of the text ahead of it showing — not a jump to the
   * middle of the box.
   */
  const reveal = useCallback((chunk: ListenChunk | undefined) => {
    const range = chunk?.range;
    if (!range || !range.startContainer.isConnected) return;
    const rect = range.getBoundingClientRect();
    if (!rect.height && !rect.width) return;

    // Only the note's own box may move: never the page around it.
    const scroller = scrollContainerOf(containerRef?.current ?? null);
    const target = scroller ?? (document.scrollingElement as HTMLElement | null);
    if (!target) return;
    const box = scroller
      ? scroller.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight, height: window.innerHeight };

    const pad = box.height * EDGE_PAD_RATIO;
    const top = box.top + pad;
    const bottom = box.bottom - pad;
    if (rect.top >= top && rect.bottom <= bottom) return; // already readable

    const delta = rect.bottom > bottom
      ? rect.bottom - (bottom - box.height * LEAD_ROOM_RATIO)
      : rect.top - top;

    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollBy({ top: delta, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [containerRef]);

  /**
   * Stop following as soon as the reader takes the scroll over.
   *
   * Scroll events Listen caused itself are expected; anything else — a wheel, a
   * swipe, the scrollbar, Page Down — means the reader is looking somewhere
   * else, and pulling the view back on the next sentence is exactly the bug.
   */
  useEffect(() => {
    const scroller = scrollContainerOf(containerRef?.current ?? null)
      ?? (document.scrollingElement as HTMLElement | null);
    if (!scroller) return;
    // The reader's own scrolling, taken from the input that causes it: a wheel,
    // a swipe, a press on the scrollbar, or a scroll key. Listen's own scrolling
    // fires none of those, so nothing has to be told apart afterwards, and no
    // window of time can swallow the moment the reader takes over.
    const handOver = () => setFollowing(false);
    const onPointerDown = (event: PointerEvent) => {
      // A press in the scrollbar gutter, not on the note's text.
      if (event.offsetX >= scroller.clientWidth) handOver();
    };
    const onKey = (event: KeyboardEvent) => {
      if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown|ArrowLeft|ArrowRight| |Spacebar)$/.test(event.key)) {
        handOver();
      }
    };
    scroller.addEventListener('wheel', handOver, { passive: true });
    scroller.addEventListener('touchstart', handOver, { passive: true });
    scroller.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      scroller.removeEventListener('wheel', handOver);
      scroller.removeEventListener('touchstart', handOver);
      scroller.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [containerRef]);

  // Follow the sentence being read, but only while the reader lets it.
  useEffect(() => {
    if (status !== 'playing' || !following) return;
    reveal(chunks[index]);
  }, [chunks, index, status, following, reveal]);

  if (!supported || chunks.length === 0) return null;

  const active = status !== 'idle';
  // Show the sentence being read, not the number finished: the first one is
  // playing from the moment Listen is pressed.
  const spoken = Math.min(index + 1, total || 1);
  const percent = total ? Math.round((index / total) * 100) : 0;

  const navButton = 'flex items-center justify-center w-8 h-8 rounded-lg border border-border text-content-secondary hover:text-content-primary hover:border-border-strong transition-colors';

  return (
    <div className={className} data-testid="notes-listen">
      <div className="flex flex-wrap items-center gap-1.5">
        {!active ? (
          <button
            type="button"
            onClick={start}
            title="Read this note aloud. Formulas, code and images are skipped. Select text first to start from there."
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-content-secondary hover:text-content-primary hover:border-accent transition-colors"
          >
            <Volume2 className="w-3.5 h-3.5" /> Listen
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={toggleVoice}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-accent bg-accent-subtle text-xs font-semibold text-accent-text transition-colors"
            >
              {status === 'playing' ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {status === 'playing' ? 'Pause' : 'Resume'}
            </button>
            <button type="button" onClick={() => seek(0)} title="Start from the beginning" aria-label="Start from the beginning" className={navButton}>
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => seek(index - 1)} title="Previous sentence" aria-label="Previous sentence" className={navButton}>
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => seek(index + 1)} title="Next sentence" aria-label="Next sentence" className={navButton}>
              <SkipForward className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => jumpParagraph(-1)} title="Previous paragraph" aria-label="Previous paragraph" className={navButton}>
              <ChevronsUp className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => jumpParagraph(1)} title="Next paragraph" aria-label="Next paragraph" className={navButton}>
              <ChevronsDown className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={stopVoice}
              aria-label="Stop reading"
              className="flex items-center justify-center w-8 h-8 rounded-lg border border-border text-content-secondary hover:text-content-primary hover:border-border-strong transition-colors"
            >
              <Square className="w-3 h-3" />
            </button>
            <select
              value={rate}
              onChange={(e) => setVoiceRate(Number(e.target.value))}
              aria-label="Reading speed"
              className="text-xs bg-bg-elevated border border-border rounded-lg px-2 py-1.5 text-content-primary outline-none focus:border-accent"
            >
              {LISTEN_RATES.map((option) => (
                <option key={option} value={option}>{option}×</option>
              ))}
            </select>
            {/* Not aria-live: a screen reader announcing "2 / 17" after every
                sentence would talk over the note it is already reading. */}
            <span className="text-xs text-content-tertiary tabular-nums">
              {spoken} / {total}
            </span>
            {/* Only while following is off: the reader scrolled away, and this
                is how the view is handed back to the voice. */}
            {!following && (
              <button
                type="button"
                onClick={() => setFollowing(true)}
                title="Scroll back to the sentence being read and follow it again"
                className="flex items-center gap-1 px-2 py-1.5 rounded-lg border border-accent bg-accent-subtle text-xs font-semibold text-accent-text transition-colors"
              >
                <Crosshair className="w-3 h-3" /> Follow
              </button>
            )}
          </>
        )}
      </div>
      {active && (
        <div className="mt-1.5 h-0.5 w-full rounded-full bg-bg-elevated overflow-hidden" aria-hidden="true">
          <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
};
