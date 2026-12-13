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
  const current = chunks[Math.min(index, total - 1)];
  const label = title.trim() || source.trim() || 'Note';

  return (
    <div
      data-testid="listen-player"
      role="group"
      aria-label="Listening"
      className="relative flex items-center gap-1 min-w-0 max-w-[52vw] sm:max-w-sm rounded-lg border border-accent/60 bg-accent-subtle pl-1 pr-0.5 py-0.5 overflow-hidden"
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

      <div className="flex flex-col justify-center min-w-0 leading-tight">
        <span className="flex items-center gap-1 min-w-0 text-[11px] font-semibold text-accent-text">
          <Volume2 className="w-3 h-3 shrink-0" aria-hidden="true" />
          <span data-testid="listen-player-title" className="truncate">{label}</span>
        </span>
        {/* The sentence being read: on a phone the title alone has to do, or the
            bar has no room left for the tools beside it. */}
        <span data-testid="listen-player-sentence" className="hidden sm:block truncate text-[10px] text-content-secondary">
          {playing ? current?.text : `Paused · ${current?.text ?? ''}`}
        </span>
      </div>

      <span className="hidden md:inline shrink-0 px-1 text-[10px] tabular-nums text-content-tertiary">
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
