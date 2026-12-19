import { useEffect, useRef, useState } from 'react';
import { Pencil, Pin, PinOff, Plus, Trash2, X } from 'lucide-react';
import type { ChatItem } from '../types/talk';
import { formatRelativeTime } from '../utils/formatters';

interface ChatManagerDrawerProps {
  chats: ChatItem[];
  activeChatId: string | null;
  isOpen: boolean;
  isPinned: boolean;
  isFirebaseConnected: boolean;
  userDisplayName?: string | null;
  userEmail?: string | null;
  onSignInWithGoogle: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onCloseDrawer: () => void;
  onTogglePin: () => void;
  onSelectChat: (chatId: string) => void;
  onCreateChat: () => void;
  onRenameChat: (chatId: string, newTitle: string) => void;
  onDeleteChat: (chatId: string) => void;
}

export function ChatManagerDrawer({
  chats,
  activeChatId,
  isOpen,
  isPinned,
  isFirebaseConnected,
  userDisplayName,
  userEmail,
  onSignInWithGoogle,
  onSignOut,
  onCloseDrawer,
  onTogglePin,
  onSelectChat,
  onCreateChat,
  onRenameChat,
  onDeleteChat,
}: ChatManagerDrawerProps) {
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingChatId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [editingChatId]);

  const startRename = (chat: ChatItem) => {
    setEditingChatId(chat.id);
    setDraftTitle(chat.title);
  };

  const commitRename = () => {
    if (!editingChatId) return;
    const trimmed = draftTitle.trim();
    if (trimmed) {
      onRenameChat(editingChatId, trimmed);
    }
    setEditingChatId(null);
  };

  const cancelRename = () => {
    setEditingChatId(null);
    setDraftTitle('');
  };

  const filteredChats = filterQuery.trim()
    ? chats.filter((c) => c.title.toLowerCase().includes(filterQuery.trim().toLowerCase()))
    : chats;

  return (
    <>
      {/* Backdrop when open and unpinned */}
      {isOpen && !isPinned ? (
        <div
          aria-hidden="true"
          onClick={onCloseDrawer}
          className="fixed inset-0 z-30 bg-transparent transition-opacity"
        />
      ) : null}

      <aside
        aria-label="Chat Manager"
        aria-hidden={!isOpen && !isPinned}
        className={`${
          isPinned
            ? 'relative shrink-0 w-72 border-r border-[#ede9f6] dark:border-[#3a3049] bg-white dark:bg-[#211a2e]'
            : 'absolute left-2 top-2 z-40 flex max-h-[calc(100%-8px)] w-[290px] flex-col overflow-hidden rounded-[13px] border border-[#cbc7e2] dark:border-[#3a3049] bg-white dark:bg-[#241d33] shadow-[0_12px_34px_rgba(48,28,86,0.16)]'
        } flex flex-col transition-transform duration-200 ease-out ${
          isOpen || isPinned
            ? 'translate-x-0 visible'
            : '-translate-x-full invisible pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-[6px] border-b border-[#ede9f6] dark:border-[#3a3049] p-2">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter chats..."
            aria-label="Filter chats"
            className="h-[27px] min-w-0 flex-1 rounded-[8px] border border-[#dad4ec] dark:border-[#3a3049] bg-[#faf8fd] dark:bg-[#211a2e] px-2 text-xs text-[#1b1726] dark:text-[#ece8f7] outline-none placeholder:text-[#9892ad] focus:border-[#b2aad3]"
          />
          <button
            type="button"
            onClick={onTogglePin}
            aria-label={isPinned ? 'Unpin Chat Manager' : 'Pin Chat Manager'}
            title={isPinned ? 'Unpin drawer' : 'Pin drawer'}
            className={`h-[27px] w-[27px] shrink-0 inline-flex items-center justify-center rounded-[8px] transition-colors ${
              isPinned
                ? 'bg-[#f2eefb] dark:bg-[#2e2440] text-[#4c2882] dark:text-[#c4b5fd]'
                : 'text-[#655f7a] dark:text-[#a79fc0] hover:bg-[#f5f2fb] dark:hover:bg-[#2a2138]'
            }`}
          >
            {isPinned ? <Pin className="w-3.5 h-3.5" /> : <PinOff className="w-3.5 h-3.5" />}
          </button>
          {!isPinned ? (
            <button
              type="button"
              onClick={onCloseDrawer}
              aria-label="Close Chat Manager"
              className="h-[27px] w-[27px] shrink-0 inline-flex items-center justify-center rounded-[8px] text-[#655f7a] dark:text-[#a79fc0] hover:bg-[#f5f2fb] dark:hover:bg-[#2a2138] transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onCreateChat}
            className="h-[27px] shrink-0 rounded-[8px] bg-[#4c2882] px-[10px] text-[11.5px] font-semibold text-white hover:bg-[#3d1e6b] inline-flex items-center gap-1 transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New</span>
          </button>
        </div>

        <div className="no-scrollbar flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {filteredChats.length === 0 ? (
            <p className="px-3 py-6 text-xs text-[#655f7a] dark:text-[#a79fc0] text-center">
              {filterQuery.trim()
                ? 'No chats match your filter.'
                : 'No chats yet. Start a new conversation above.'}
            </p>
          ) : (
            filteredChats.map((chat) => {
              const isSelected = chat.id === activeChatId;
              const isEditing = editingChatId === chat.id;
              return (
                <div
                  key={chat.id}
                  className={`group rounded-[8px] border transition-colors ${
                    isSelected
                      ? 'bg-[#f2eefb] dark:bg-[#2e2440] border-[#d8cef0] dark:border-[#4c3a6b]'
                      : 'bg-transparent border-transparent hover:bg-[#f5f2fb] dark:hover:bg-[#2a2138]'
                  }`}
                >
                  {isEditing ? (
                    <div className="p-2">
                      <label className="sr-only" htmlFor={`rename-${chat.id}`}>
                        Rename chat
                      </label>
                      <input
                        id={`rename-${chat.id}`}
                        ref={renameInputRef}
                        type="text"
                        dir="auto"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                        onBlur={cancelRename}
                        className="bidi-plaintext w-full px-2.5 py-1.5 text-sm rounded-md border border-[#4c2882] dark:border-[#7c5cbf] bg-white dark:bg-[#211a2e] text-[#1b1726] dark:text-[#ece8f7] focus:outline-none"
                      />
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-1 p-2.5">
                      <button
                        type="button"
                        onClick={() => onSelectChat(chat.id)}
                        className="flex-1 min-w-0 text-left focus-visible:outline-2 focus-visible:outline-sky-600 rounded"
                      >
                        <div dir="auto" className="bidi-plaintext truncate text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">
                          {chat.title}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[#655f7a] dark:text-[#a79fc0] tabular-nums">
                          {chat.messages.length} · {formatRelativeTime(chat.updatedAt)}
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => startRename(chat)}
                          aria-label={`Rename ${chat.title}`}
                          title="Rename"
                          className="h-7 w-7 inline-flex items-center justify-center rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white transition-colors"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteChat(chat.id)}
                          aria-label={`Delete ${chat.title}`}
                          title="Delete"
                          className="h-7 w-7 inline-flex items-center justify-center rounded text-slate-500 dark:text-slate-400 hover:bg-red-100 dark:hover:bg-red-950/60 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}
