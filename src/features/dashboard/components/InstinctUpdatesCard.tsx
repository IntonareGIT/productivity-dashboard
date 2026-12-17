import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Sparkles, ChevronDown, ChevronUp, Plus } from 'lucide-react';
import { format } from 'date-fns';
import { db } from '../../../db/db';
import { newId } from '../../../utils/id';
import { Card } from '../../../components/ui/Card';
import type { InstinctUpdate } from '../../../types';

const stamp = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : format(d, 'EEE, MMM d · h:mm a');
};

const KindBadge: React.FC<{ kind: InstinctUpdate['kind'] }> = ({ kind }) => (
  <span
    className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${
      kind === 'daily'
        ? 'bg-accent-subtle text-accent-text'
        : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
    }`}
  >
    {kind === 'daily' ? 'DAILY' : 'UPDATE'}
  </span>
);

const Entry: React.FC<{ update: InstinctUpdate; defaultOpen?: boolean }> = ({ update, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-xl border border-border bg-bg-elevated/40 px-3 py-2.5">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 text-left"
        aria-expanded={open}
      >
        <KindBadge kind={update.kind} />
        <span className="flex-1 min-w-0">
          <span className="block text-xs font-semibold text-content-primary truncate">
            {update.title}
          </span>
          <span className="block text-[10px] text-content-tertiary">{stamp(update.createdAt)}</span>
        </span>
        {open ? (
          <ChevronUp className="w-4 h-4 text-content-tertiary shrink-0" />
        ) : (
          <ChevronDown className="w-4 h-4 text-content-tertiary shrink-0" />
        )}
      </button>
      {open && (
        <p className="mt-2 text-xs text-content-secondary whitespace-pre-wrap leading-relaxed">
          {update.body}
        </p>
      )}
    </div>
  );
};

/**
 * The homepage feed Abu writes to: the nightly summary (posted with the
 * daily plan) plus any important update or reminder in between. Newest first,
 * the latest entry open by default, older ones a tap away.
 *
 * Writes are data, not code: the row lives in the synced `instinctUpdates`
 * table, so posting a new summary never needs a deploy. The composer is also
 * how Abu posts when driving the site UI, and the same table is
 * reachable from the console via `window.__db`.
 */
export const InstinctUpdatesCard: React.FC = () => {
  const updates = useLiveQuery(
    () => db.instinctUpdates.orderBy('createdAt').reverse().toArray(),
    [],
  ) ?? [];

  const [composerOpen, setComposerOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  /**
   * Folded down to the header, remembered across reloads.
   *
   * Same shape as the dashboard's other view state (`dash.todayExpanded`): a
   * localStorage flag read once at mount and written on every toggle, so the
   * card is where the reader left it next time the page opens. Per device, not
   * synced — collapsing a card on the phone should not change the laptop.
   */
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('dash.fromInstinctCollapsed') === '1'; } catch { return false; }
  });
  const setCollapsedPersisted = (next: boolean) => {
    setCollapsed(next);
    try { localStorage.setItem('dash.fromInstinctCollapsed', next ? '1' : '0'); } catch { /* ignore */ }
  };

  const save = async () => {
    const trimmedBody = body.trim();
    if (!trimmedBody) return;
    const trimmedTitle = title.trim();
    await db.instinctUpdates.add({
      id: newId(),
      createdAt: new Date().toISOString(),
      kind: 'update',
      title: trimmedTitle || format(new Date(), "'Update - 'EEE, MMM d"),
      body: trimmedBody,
    });
    setTitle('');
    setBody('');
    setComposerOpen(false);
  };

  const [latest, ...older] = updates;

  return (
    <Card
      title="From Abu"
      subtitle="Daily summary and updates"
      collapsed={collapsed}
      action={
        <div className="flex items-center gap-3 shrink-0">
          <button
            // Opening the composer on a folded card unfolds it first: a form
            // that opens out of sight is worse than no button at all.
            onClick={() => {
              if (collapsed) setCollapsedPersisted(false);
              setComposerOpen((v) => !v);
            }}
            className="flex items-center gap-1 whitespace-nowrap text-xs font-medium text-accent hover:underline"
            aria-expanded={composerOpen}
          >
            <Plus className="w-3 h-3" /> Add update
          </button>
          <button
            onClick={() => setCollapsedPersisted(!collapsed)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand From Abu' : 'Collapse From Abu'}
            title={collapsed ? 'Expand From Abu' : 'Collapse From Abu'}
            className="flex items-center justify-center w-7 h-7 rounded-lg border border-border text-content-secondary hover:text-content-primary hover:border-border-strong transition-colors"
          >
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      }
    >
      {/* The card folds down to its header; nothing here is removed, only hidden. */}
      {!collapsed && (
        <>
        {composerOpen && (
          <div className="mb-3 rounded-xl border border-border bg-bg-elevated/40 p-3 space-y-2">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Title (optional)"
              className="w-full px-2.5 py-1.5 rounded-lg border border-border bg-bg text-xs text-content-primary placeholder:text-content-tertiary"
            />
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="What should Omar know?"
              rows={4}
              className="w-full px-2.5 py-1.5 rounded-lg border border-border bg-bg text-xs text-content-primary placeholder:text-content-tertiary resize-y"
            />
            <div className="flex items-center gap-2">
              <button
                onClick={() => void save()}
                disabled={!body.trim()}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-accent hover:bg-accent-hover text-white transition-colors disabled:opacity-50"
              >
                Post
              </button>
              <button
                onClick={() => { setComposerOpen(false); setTitle(''); setBody(''); }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold text-content-secondary hover:bg-bg-elevated transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {updates.length === 0 && !composerOpen ? (
          <div className="flex items-start gap-2.5 text-xs text-content-tertiary">
            <Sparkles className="w-4 h-4 mt-0.5 shrink-0 text-accent" />
            <p>
              Nothing here yet. Abu posts the daily summary with the daily
              plan, plus important updates and reminders in between.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {latest && <Entry update={latest} defaultOpen />}
            {older.length > 0 && (
              <div className="space-y-2">
                {older.map((u) => (
                  <Entry key={u.id} update={u} />
                ))}
              </div>
            )}
          </div>
        )}
        </>
      )}
    </Card>
  );
};
