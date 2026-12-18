import React from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Timer, Play, Pause, RotateCcw, SkipForward } from 'lucide-react';
import { usePomodoroStore, type PomodoroPhase } from '../../stores/usePomodoroStore';
import { db } from '../../db/db';
import { SessionLog } from './components/SessionLog';
import { PomodoroDots } from '../../components/layout/PomodoroDots';

const PHASE_LABELS: Record<PomodoroPhase, string> = {
  focus: 'Focus',
  short_break: 'Short break',
  long_break: 'Long break',
};

const PHASE_ORDER: PomodoroPhase[] = ['focus', 'short_break', 'long_break'];

function formatSeconds(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const RING_SIZE = 264;
const RING_STROKE = 12;
const RING_R = (RING_SIZE - RING_STROKE) / 2;
const RING_C = 2 * Math.PI * RING_R;

export const FocusPage: React.FC = () => {
  const {
    isRunning,
    timeLeft,
    totalDuration,
    currentPhase,
    completedFocusCycles,
    cycleActive,
    currentSubject,
    settings,
    lastEvent,
    startTimer,
    pauseTimer,
    resetTimer,
    skipPhase,
    setPhase,
    setSubject,
    focusSubjectId,
    focusTopicId,
    setFocusTarget,
    focusTaskId,
    setFocusTask,
  } = usePomodoroStore();

  const [confirmStop, setConfirmStop] = React.useState(false);

  const subjects = useLiveQuery(() => db.subjects.toArray()) ?? [];
  const allTopics = useLiveQuery(() => db.topics.toArray()) ?? [];
  const allTodos = useLiveQuery(() => db.todos.toArray(), []) ?? [];
  // Optional task for the session: open tasks only; ones linked to the picked
  // subject/topic float to the top. Never auto-completed - ticking stays manual.
  const openTodos = allTodos
    .filter((t) => !t.done)
    .sort((a, b) => {
      const score = (t: typeof a) =>
        (focusTopicId && t.topicId === focusTopicId ? 0 : focusSubjectId && t.subjectId === focusSubjectId ? 1 : 2);
      // A row written through the Abu API can arrive without a createdAt
      // stamp; a missing one sorts first and must never crash the page.
      return score(a) - score(b) || (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    });
  const selectedSubject = focusSubjectId ? subjects.find((s) => s.id === focusSubjectId) ?? null : null;
  const subjectTopics = focusSubjectId
    ? allTopics.filter((t) => t.subjectId === focusSubjectId).sort((a, b) => a.order - b.order)
    : [];
  const selectedTopic = focusTopicId ? subjectTopics.find((t) => t.id === focusTopicId) ?? null : null;

  const handleSubjectChange = (id: string) => {
    const s = id ? subjects.find((x) => x.id === id) : null;
    setFocusTarget(id || null, null, s ? s.name : 'General Study');
  };
  const handleTopicChange = (id: string) => {
    const t = id ? subjectTopics.find((x) => x.id === id) : null;
    const label = t && selectedSubject ? `${selectedSubject.name} — ${t.title}` : selectedSubject ? selectedSubject.name : 'General Study';
    setFocusTarget(focusSubjectId, id || null, label);
  };

  const progress = totalDuration > 0 ? timeLeft / totalDuration : 0;
  const statusText = isRunning
    ? 'Running'
    : timeLeft < totalDuration
    ? 'Paused'
    : 'Idle';

  return (
    <div className="space-y-4 max-w-xl mx-auto">
      {/* Header */}
      <div className="flex items-center space-x-2.5">
        <Timer className="w-6 h-6 text-accent shrink-0" />
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-content-primary">
            Focus
          </h1>
          <p className="text-xs text-content-tertiary">
            {settings.focusDuration}/{settings.shortBreakDuration}/
            {settings.longBreakDuration} · long break after{' '}
            {settings.cyclesBeforeLongBreak} cycles
          </p>
        </div>
      </div>

      {/* Large minimal countdown */}
      <div className="rounded-2xl border border-border bg-bg-surface p-5 sm:p-8 flex flex-col items-center">
        {/* Phase chips */}
        <div className="flex rounded-xl border border-border bg-bg-elevated/40 p-1 mb-6">
          {PHASE_ORDER.map((phase) => (
            <button
              key={phase}
              onClick={() => setPhase(phase)}
              className={`px-3 py-1.5 min-h-[36px] rounded-lg text-xs font-semibold transition-colors ${
                currentPhase === phase
                  ? 'bg-accent text-white'
                  : 'text-content-secondary hover:text-content-primary'
              }`}
            >
              {PHASE_LABELS[phase]}
            </button>
          ))}
        </div>

        {/* Ring (scales down on narrow screens — never overflows) */}
        <div className="relative w-full max-w-[264px] aspect-square">
          <svg
            viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
            className="w-full h-full"
            aria-hidden="true"
          >
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_R}
              fill="none"
              stroke="var(--bg-surface-elevated)"
              strokeWidth={RING_STROKE}
            />
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_R}
              fill="none"
              stroke="var(--accent-primary)"
              strokeWidth={RING_STROKE}
              strokeLinecap="round"
              strokeDasharray={RING_C}
              strokeDashoffset={RING_C * (1 - progress)}
              transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
              style={{ transition: 'stroke-dashoffset 0.4s linear' }}
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="font-mono text-5xl sm:text-6xl font-bold tracking-tight text-content-primary">
              {formatSeconds(timeLeft)}
            </span>
            <span className="flex items-center gap-1.5 mt-2 text-xs font-semibold text-content-secondary">
              <span
                className={`w-2 h-2 rounded-full ${
                  isRunning
                    ? 'bg-emerald-500 animate-pulse'
                    : timeLeft < totalDuration
                    ? 'bg-amber-500'
                    : 'bg-content-tertiary'
                }`}
              />
              {statusText} · {PHASE_LABELS[currentPhase]}
            </span>
            {/* Cycle progress dots */}
            <PomodoroDots
              completed={completedFocusCycles}
              total={settings.cyclesBeforeLongBreak}
              isCurrentActive={
                currentPhase === 'focus' && (isRunning || timeLeft < totalDuration)
              }
              className="mt-3"
            />
          </div>
        </div>

        {/* Focus target: optional subject + topic selector (persisted on focus sessions) */}
        <div className="w-full mt-6 space-y-2">
          <span className="block text-xs text-content-secondary text-center">
            What are you focusing on?
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <select
              value={focusSubjectId ?? ''}
              onChange={(e) => handleSubjectChange(e.target.value)}
              aria-label="Focus subject"
              className="w-full bg-bg-elevated/50 border border-border rounded-xl px-3 py-3 text-sm text-content-primary outline-none focus:border-accent"
            >
              <option value="">No subject (general)</option>
              {subjects.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
            <select
              value={focusTopicId ?? ''}
              onChange={(e) => handleTopicChange(e.target.value)}
              disabled={!focusSubjectId}
              aria-label="Focus topic"
              className="w-full bg-bg-elevated/50 border border-border rounded-xl px-3 py-3 text-sm text-content-primary outline-none focus:border-accent disabled:opacity-50"
            >
              <option value="">{focusSubjectId ? 'Whole subject' : 'Select a subject first'}</option>
              {subjectTopics.map((t) => (
                <option key={t.id} value={t.id}>{t.title}</option>
              ))}
            </select>
          </div>
          {openTodos.length > 0 && (
            <select
              value={focusTaskId ?? ''}
              onChange={(e) => setFocusTask(e.target.value || null)}
              aria-label="Focus task (optional)"
              className="w-full bg-bg-elevated/50 border border-border rounded-xl px-3 py-3 text-sm text-content-primary outline-none focus:border-accent"
            >
              <option value="">No task (optional)</option>
              {openTodos.map((t) => (
                <option key={t.id} value={t.id}>{t.title}</option>
              ))}
            </select>
          )}
          <input
            value={currentSubject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="e.g. Graph algorithms problem set"
            className="w-full bg-bg-elevated/50 border border-border rounded-xl px-4 py-3 text-sm text-content-primary text-center outline-none focus:border-accent placeholder:text-content-tertiary"
          />
          {(selectedSubject || selectedTopic) && (
            <p className="text-[11px] text-content-tertiary text-center">
              Sessions will be linked to {selectedSubject?.name}{selectedTopic ? ` › ${selectedTopic.title}` : ''}
            </p>
          )}
        </div>

        {/* Controls */}
        <div className="flex items-center justify-center gap-3 mt-5 w-full">
          <button
            onClick={() => {
              if (cycleActive) {
                setConfirmStop(true);
              } else {
                resetTimer();
              }
            }}
            aria-label="Reset timer"
            className="p-4 rounded-2xl border border-border bg-bg-elevated/50 hover:bg-bg-elevated text-content-secondary hover:text-content-primary transition-colors"
          >
            <RotateCcw className="w-5 h-5" />
          </button>

          {isRunning ? (
            <button
              onClick={pauseTimer}
              className="flex-1 sm:flex-none sm:w-48 flex items-center justify-center gap-2 py-4 min-h-[56px] rounded-2xl bg-bg-elevated border border-border-strong hover:bg-border text-content-primary font-semibold transition-colors"
            >
              <Pause className="w-5 h-5" />
              Pause
            </button>
          ) : (
            <button
              onClick={startTimer}
              className="flex-1 sm:flex-none sm:w-48 flex items-center justify-center gap-2 py-4 min-h-[56px] rounded-2xl bg-accent hover:bg-accent-hover text-white font-semibold shadow-lg shadow-accent/20 transition-colors"
            >
              <Play className="w-5 h-5 fill-current" />
              {timeLeft < totalDuration ? 'Resume' : 'Start'}
            </button>
          )}

          <button
            onClick={skipPhase}
            aria-label="Skip to next phase"
            className="p-4 rounded-2xl border border-border bg-bg-elevated/50 hover:bg-bg-elevated text-content-secondary hover:text-content-primary transition-colors"
          >
            <SkipForward className="w-5 h-5" />
          </button>
        </div>

        {confirmStop && (
          <div className="fixed inset-0 z-50 flex items-center justify-center">
            <div
              className="fixed inset-0 bg-black/50"
              onClick={() => setConfirmStop(false)}
              aria-hidden="true"
            />
            <div className="relative bg-bg-surface border border-border rounded-xl p-4 shadow-xl w-full max-w-sm">
              <p className="text-sm text-content-primary mb-3">
                End this Pomodoro cycle? Block {completedFocusCycles + 1} of{' '}
                {settings.cyclesBeforeLongBreak} will be lost.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setConfirmStop(false)}
                  className="px-3 py-2 rounded-lg text-content-secondary hover:bg-bg-elevated transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    setConfirmStop(false);
                    resetTimer();
                  }}
                  className="px-3 py-2 rounded-lg bg-accent text-white hover:bg-accent-hover transition-colors"
                >
                  End cycle
                </button>
              </div>
            </div>
          </div>
        )}

        {lastEvent && (
          <p className="text-xs text-content-tertiary mt-4 text-center">{lastEvent}</p>
        )}
      </div>

      {/* Collapsed session log below the timer */}
      <SessionLog />
    </div>
  );
};
