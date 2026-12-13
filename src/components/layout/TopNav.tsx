import React, { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { Sun, Moon, Columns2 } from 'lucide-react';
import { useStatusThemeStore } from '../../stores/useStatusThemeStore';
import { ProfileMenu } from './ProfileMenu';
import { AssistantMenu } from './AssistantMenu';
import { FocusTimerWidget } from './FocusTimerWidget';
import { QuickCaptureButton } from '../../features/capture/QuickCapture';
import { ListenPlayer } from './ListenPlayer';
import { navItems, type NavTab } from './Sidebar';

interface TopNavProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  splitOpen?: boolean;
  onToggleSplit?: () => void;
}

/**
 * Top navigation: brand and every destination on one line, tools on the right.
 * Replaces the sidebar. On phones only the brand, date and tools show; the
 * destinations live in the bottom bar.
 */
export const TopNav: React.FC<TopNavProps> = ({ activeTab, onSelectTab, splitOpen, onToggleSplit }) => {
  const [now, setNow] = useState(new Date());
  const { colorScheme, toggleColorScheme } = useStatusThemeStore();

  useEffect(() => {
    if (splitOpen) return;
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, [splitOpen]);

  return (
    <header className="h-14 shrink-0 sticky top-0 z-30 border-b border-border bg-bg px-2 sm:px-3 md:px-6 flex items-center gap-1 sm:gap-2">
      <button onClick={() => onSelectTab('dashboard')} className="flex items-center gap-2 mr-1 md:mr-4 shrink-0" aria-label="Dashboard">
        <span className="w-7 h-7 rounded-md bg-accent text-white font-bold text-sm flex items-center justify-center">P</span>
        <span className="hidden sm:inline font-semibold text-sm text-content-primary">Productivity</span>
      </button>

      {!splitOpen ? (
        <nav
        // `overflow-hidden` is load-bearing: when the bar is tight (a running
        // focus timer plus the Listen player) this row is squeezed below its
        // content, and without clipping its icons spilled out to the right and
        // showed through the player's translucent background as ghosts over the
        // note title.
        className="hidden md:flex items-center gap-0.5 min-w-0 overflow-hidden"
        aria-label="Main"
      >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => onSelectTab(item.id)}
                title={item.label}
                aria-current={active ? 'page' : undefined}
                className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 rounded-lg text-sm font-medium ${active ? 'nav-item-active' : 'nav-item'}`}
              >
                <Icon className="w-4 h-4" />
                <span className={active ? 'inline' : 'hidden 2xl:inline'}>{item.label}</span>
              </button>
            );
          })}
        </nav>
      ) : (
        <span className="text-[11px] font-semibold uppercase tracking-wider text-content-tertiary">Split view</span>
      )}

      <div className="flex-1" />

      {/* Reading a note does not depend on the view that started it, so its
          controls live here, where they are always reachable — including with
          the split view closed. Renders nothing while nothing is being read. */}
      <ListenPlayer />

      {!splitOpen && (
        <span data-testid="topbar-clock" className="hidden xl:inline text-xs text-content-secondary whitespace-nowrap mr-1">
          {format(now, 'EEE, MMM d')} <span className="font-mono">{format(now, 'HH:mm')}</span>
        </span>
      )}
      {/* The running timer keeps its own width in the row (shrink-0), so the
          player beside it is the only thing that gives way. It used to be a
          block that shrank with its content overflowing, which is what let the
          player's text run into the countdown. The clock keeps its place too:
          only the player may shrink. */}
      <div className="shrink-0"><FocusTimerWidget isCollapsed={false} /></div>
      <AssistantMenu />
      <QuickCaptureButton />
      <button
        onClick={toggleColorScheme}
        aria-label="Toggle Light/Dark Theme"
        className="hidden md:inline-flex p-1.5 rounded-lg text-content-secondary hover:text-content-primary hover:bg-bg-elevated"
      >
        {colorScheme === 'dark' ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-slate-700" />}
      </button>
      {onToggleSplit && (
        <button
          onClick={onToggleSplit}
          aria-label={splitOpen ? 'Close split view' : 'Open split view'}
          aria-pressed={splitOpen}
          className={`inline-flex p-1.5 rounded-lg ${splitOpen ? 'text-accent bg-accent-subtle' : 'text-content-secondary hover:text-content-primary hover:bg-bg-elevated'}`}
        >
          <Columns2 className="w-4 h-4" />
        </button>
      )}
      <ProfileMenu onNavigate={onSelectTab} />
    </header>
  );
};
