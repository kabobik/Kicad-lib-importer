import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

export const CommandPalette: React.FC = () => {
  const { t } = useI18n();
  const { dialog, closeDialog, commands } = useWorkbench();

  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const isOpen = dialog.kind === 'command-palette';

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [isOpen]);

  const items = useMemo(() => {
    if (!isOpen) return [];
    const q = query.trim().toLocaleLowerCase();
    return commands
      .listEnabled()
      .filter((cmd) => cmd.id !== 'tools.commandPalette')
      .map((cmd) => ({
        cmd,
        label: t(cmd.labelKey),
        shortcut: cmd.shortcut ?? '',
      }))
      .filter((item) =>
        !q || `${item.label} ${item.shortcut} ${item.cmd.id}`.toLocaleLowerCase().includes(q),
      );
  }, [isOpen, query, commands, t]);

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeDialog();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeDialog();
        }
      }}
    >
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
      >
        <div className="dialog-head">
          <h2 id="command-palette-title">{t('dialogs.commandPaletteTitle')}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={t('dialogs.close')}
            onClick={closeDialog}
          >
            <Icon name="close" />
          </button>
        </div>

        <div id="dialog-content">
          <input
            ref={inputRef}
            className="dialog-query"
            type="search"
            value={query}
            placeholder={t('dialogs.commandPalettePlaceholder')}
            aria-label={t('dialogs.commandPalettePlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const first = items[0];
                if (first) {
                  closeDialog();
                  void commands.execute(first.cmd.id);
                }
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                listRef.current?.querySelector('button')?.focus();
              }
            }}
          />

          <div ref={listRef} className="pick-list">
            {items.length === 0 ? (
              <p className="helper">{t('dialogs.noMatches')}</p>
            ) : (
              items.map(({ cmd, label, shortcut }) => (
                <button
                  key={cmd.id}
                  type="button"
                  className="pick-row"
                  onClick={() => {
                    closeDialog();
                    void commands.execute(cmd.id);
                  }}
                >
                  <span>{label}</span>
                  {shortcut && <small>{shortcut}</small>}
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
