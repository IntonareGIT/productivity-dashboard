import React from 'react';
import { Pause, Play, Square, Volume2 } from 'lucide-react';
import { stop, toggle, useListenState } from '../../features/library/components/listenEngine';

/**
 * The Listen control that lives in the top bar.
 *
 * Reading a note no longer belongs to the view that started it: the queue sits
 * in `listenEngine`, which outlives every pane and tab. That is what makes this
 * control necessary — with the split view closed there is no transport left on
 * screen, so play/pause and stop have to be somewhere that is always there.
 *
 * It shows up only while something is playing or paused, and says what is being
 * read (the note's title) and where in it the voice is. Nothing is rendered when
 * nothing is playing, so the bar stays as quiet as it was before.
 */
export const ListenPlayer: React.FC = () => {
  const { status, index, chunks, title, source } = useListenState();
  if (status === 'idle' || chunks.length === 0) return null;

  const playing = status === 'playing';
  const total = chunks.length;
  const label = title.trim() || source.trim() || 'Note';

  return (
    <div
      data-testid="listen-player"
      role="group"
      aria-label="Listening"
      className="flex items-center gap-1 min-w-[56px] shrink rounded-lg border border-accent/60 bg-accent-subtle pl-1 pr-0.5 py-0.5"
    >
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? 'Pause reading' : 'Resume reading'}
        title={playing ? 'Pause reading' : 'Resume reading'}
        className="flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-accent-text hover:bg-accent/15 transition-colors"
      >
        {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
      </button>

      {/* ONE line, and the only part of the bar allowed to give way: the title
          truncates with an ellipsis so the timer and the tools beside it keep
          the space they need instead of being pushed into. */}
      <span className="flex items-center gap-1 min-w-0">
        <Volume2 className="hidden 2xl:block w-3 h-3 shrink-0 text-accent-text" aria-hidden="true" />
        <span
          data-testid="listen-player-title"
          className="truncate text-[11px] font-semibold text-accent-text"
        >
          {label}
        </span>
      </span>

      {/* The counter is the first thing to go: it is the least of what the bar
          carries, and dropping it buys the note's title real characters. */}
      <span className="hidden 2xl:inline shrink-0 px-1 text-[10px] tabular-nums text-content-tertiary">
        {Math.min(index + 1, total)}/{total}
      </span>

      <button
        type="button"
        onClick={stop}
        aria-label="Stop reading"
        title="Stop reading"
        className="flex items-center justify-center w-6 h-7 shrink-0 rounded-md text-content-secondary hover:text-content-primary hover:bg-bg-elevated transition-colors"
      >
        <Square className="w-3 h-3" />
      </button>

    </div>
  );
};
