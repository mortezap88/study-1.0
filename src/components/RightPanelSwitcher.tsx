import { BookOpen, Database, FileText, HelpCircle, Loader2 } from 'lucide-react';
import type { ModeTab } from '../types/talk';

interface RightPanelSwitcherProps {
  activeTab: ModeTab;
  onSelectTab: (tab: ModeTab) => void;
  isCompacting: boolean;
  memoryError?: string;
}

const RIGHT_TABS: Array<{ id: ModeTab; label: string; Icon: typeof BookOpen }> = [
  { id: 'notes', label: 'Notepad', Icon: FileText },
  { id: 'textbook', label: 'Textbook', Icon: BookOpen },
  { id: 'questions', label: 'Questions', Icon: HelpCircle },
  { id: 'memory', label: 'Memory', Icon: Database },
];

export function RightPanelSwitcher({
  activeTab,
  onSelectTab,
  isCompacting,
  memoryError,
}: RightPanelSwitcherProps) {
  return (
    <nav
      role="tablist"
      aria-orientation="horizontal"
      aria-label="Study workspace right panel"
      className="inline-flex items-center gap-[2px]"
    >
      {RIGHT_TABS.map(({ id, label, Icon }) => {
        const isActive = activeTab === id;
        const isMemory = id === 'memory';
        const accessibleName = label;

        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-label={accessibleName}
            title={
              isMemory && memoryError
                ? `Memory error: ${memoryError}`
                : isMemory && isCompacting
                ? 'Updating memory…'
                : accessibleName
            }
            onClick={() => onSelectTab(id)}
            className={`talk-bar-btn relative ${isActive ? 'is-active' : ''}`}
          >
            {isMemory && isCompacting ? (
              <Loader2 className="w-[14px] h-[14px] animate-spin" />
            ) : (
              <Icon className="w-[14px] h-[14px]" />
            )}
            {isMemory && memoryError ? (
              <span
                aria-label="Memory compaction failed"
                className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500 ring-2 ring-[#090a0d] dark:ring-[#f4f6f9]"
              />
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
