import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLayoutStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon } from './Icons';
import { useI18n, useWorkbench } from '../workbench-context';

interface MenuEntrySpec {
  id: string;
  labelKey: string;
  shortcut?: string;
}

interface MenuGroupSpec {
  id: string;
  labelKey: string;
  items: Array<MenuEntrySpec | null>;
}

export const MenuBar: React.FC = () => {
  const { t } = useI18n();
  const { hostConfig, commands, activeTab, setDialog } = useWorkbench();
  const leftOpen = useLayoutStore((s) => s.leftOpen);
  const rightOpen = useLayoutStore((s) => s.rightOpen);
  const activeLeftPanel = useLayoutStore((s) => s.activeLeftPanel);
  const activeRightPanel = useLayoutStore((s) => s.activeRightPanel);
  const toggleSide = useLayoutStore((s) => s.toggleSide);

  // Subscribe to workspace state changes for menu enablement/checkmarks
  useWorkspaceStore((s) => s.activeTabId);
  useWorkspaceStore((s) => s.projects.size);

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [compactOpen, setCompactOpen] = useState(false);
  const [popupPos, setPopupPos] = useState<{ left: number; top: number }>({ left: 8, top: 48 });
  const [cmdTick, setCmdTick] = useState(0);

  const popupRef = useRef<HTMLDivElement | null>(null);
  const menuRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const compactRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => commands.subscribe(() => setCmdTick((n) => n + 1)), [commands]);

  const menus = useMemo<MenuGroupSpec[]>(() => {
    const kind = activeTab?.kind;
    const placeItems: Array<MenuEntrySpec | null> =
      kind === 'sch'
        ? [
            { id: 'place.symbol', labelKey: 'commands.placeSymbol', shortcut: 'A' },
            { id: 'place.wire', labelKey: 'commands.drawWire', shortcut: 'W' },
          ]
        : kind === 'pcb'
          ? [
              { id: 'place.footprint', labelKey: 'commands.placeFootprint', shortcut: 'A' },
              { id: 'route.track', labelKey: 'commands.routeTrack', shortcut: 'X' },
            ]
          : kind === 'sym'
            ? [{ id: 'place.pin', labelKey: 'commands.placePin', shortcut: 'A' }]
            : kind === 'fp'
              ? [{ id: 'place.pad', labelKey: 'commands.placePad', shortcut: 'A' }]
              : [{ id: 'place.item', labelKey: 'commands.placeItem', shortcut: 'A' }];

    const inspectItems: Array<MenuEntrySpec | null> = [
      { id: 'inspect.measure', labelKey: 'commands.measureDistance', shortcut: 'M' },
      { id: 'inspect.properties', labelKey: 'commands.inspectProperties' },
    ];
    if (kind === 'sch') {
      inspectItems.push(null, { id: 'inspect.erc', labelKey: 'commands.runErc' });
    } else if (kind === 'pcb') {
      inspectItems.push(null, { id: 'inspect.drc', labelKey: 'commands.runDrc' });
    }

    const list: MenuGroupSpec[] = [
      {
        id: 'file',
        labelKey: 'menu.file',
        items: [
          { id: 'file.openProject', labelKey: 'commands.openProject', shortcut: 'Ctrl+Alt+O' },
          { id: 'file.openFile', labelKey: 'commands.openFile', shortcut: 'Ctrl+O' },
          { id: 'file.save', labelKey: 'commands.save', shortcut: 'Ctrl+S' },
          { id: 'file.exportZip', labelKey: 'commands.exportZip' },
          null,
          { id: 'file.closeTab', labelKey: 'commands.closeTab' },
          { id: 'file.closeProject', labelKey: 'commands.closeProject' },
        ],
      },
      {
        id: 'edit',
        labelKey: 'menu.edit',
        items: [
          { id: 'edit.undo', labelKey: 'commands.undo', shortcut: 'Ctrl+Z' },
          { id: 'edit.redo', labelKey: 'commands.redo', shortcut: 'Ctrl+Shift+Z' },
          null,
          { id: 'edit.rotate', labelKey: 'commands.rotate', shortcut: 'R' },
          { id: 'edit.delete', labelKey: 'commands.delete', shortcut: 'Del' },
        ],
      },
      {
        id: 'view',
        labelKey: 'menu.view',
        items: [
          { id: 'view.panelFiles', labelKey: 'commands.panelFiles' },
          { id: 'view.panelLibrary', labelKey: 'commands.panelLibrary' },
          { id: 'view.panelProperties', labelKey: 'commands.panelProperties' },
          { id: 'view.panelAppearance', labelKey: 'commands.panelAppearance' },
          { id: 'view.panelNets', labelKey: 'commands.panelNets' },
          null,
          { id: 'view.toggleLeft', labelKey: 'commands.toggleLeftPanel', shortcut: 'Ctrl+B' },
          { id: 'view.toggleRight', labelKey: 'commands.toggleRightPanel', shortcut: 'Ctrl+Alt+B' },
          null,
          { id: 'view.toggleGrid', labelKey: 'commands.toggleGrid', shortcut: 'G' },
          { id: 'view.gridOptions', labelKey: 'commands.gridOptions' },
          null,
          { id: 'view.zoomIn', labelKey: 'commands.zoomIn', shortcut: '+' },
          { id: 'view.zoomOut', labelKey: 'commands.zoomOut', shortcut: '−' },
          { id: 'view.zoomFit', labelKey: 'commands.zoomFit', shortcut: 'Home' },
        ],
      },
      {
        id: 'place',
        labelKey: 'menu.place',
        items: placeItems,
      },
    ];

    if (kind === 'pcb') {
      list.push({
        id: 'route',
        labelKey: 'menu.route',
        items: [
          { id: 'route.track', labelKey: 'commands.routeTrack', shortcut: 'X' },
          { id: 'route.via', labelKey: 'commands.placeVia', shortcut: 'V' },
        ],
      });
    }

    list.push({
      id: 'inspect',
      labelKey: 'menu.inspect',
      items: inspectItems,
    });

    if (kind !== 'sym') {
      list.push({
        id: 'tools',
        labelKey: 'menu.tools',
        items: [
          { id: 'tools.gotoBoard', labelKey: 'commands.gotoBoard' },
          { id: 'tools.gotoSch', labelKey: 'commands.gotoSch' },
          { id: 'tools.gotoSym', labelKey: 'commands.gotoSym' },
          { id: 'tools.gotoFp', labelKey: 'commands.gotoFp' },
          null,
          { id: 'tools.updatePcbFromSch', labelKey: 'commands.updatePcbFromSch', shortcut: 'F8' },
          null,
          { id: 'tools.commandPalette', labelKey: 'commands.commandPalette', shortcut: 'Ctrl+K' },
        ],
      });
    }

    list.push(
      {
        id: 'settings',
        labelKey: 'menu.settings',
        items: [
          { id: 'settings.preferences', labelKey: 'commands.preferences', shortcut: 'Ctrl+,' },
          { id: 'view.gridOptions', labelKey: 'commands.gridOptions' },
          { id: 'settings.switchLocale', labelKey: 'commands.switchLocale' },
        ],
      },
      {
        id: 'help',
        labelKey: 'menu.help',
        items: [{ id: 'help.shortcuts', labelKey: 'commands.shortcuts', shortcut: 'F1' }],
      },
    );

    void cmdTick;
    return list;
  }, [activeTab?.kind, cmdTick]);

  const activeMenu = useMemo(
    () => menus.find((m) => m.id === openMenuId) ?? null,
    [menus, openMenuId],
  );

  const openMenuAt = (menuId: string, anchor: HTMLElement | null) => {
    setCompactOpen(false);
    setOpenMenuId(menuId);
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const maxLeft = typeof window !== 'undefined' ? Math.max(4, window.innerWidth - 230) : rect.left;
      setPopupPos({
        left: Math.max(4, Math.min(rect.left, maxLeft)),
        top: rect.bottom + 3,
      });
    }
  };

  useEffect(() => {
    if (!openMenuId && !compactOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (popupRef.current?.contains(target)) return;
      if (target.closest('[data-menu]') || target.closest('#compact-menu')) return;
      setOpenMenuId(null);
      setCompactOpen(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenMenuId(null);
        setCompactOpen(false);
      }
    };

    const handleResize = () => {
      setOpenMenuId(null);
      setCompactOpen(false);
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
    };
  }, [openMenuId, compactOpen]);

  const handlePopupKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!popupRef.current) return;
    const buttons = Array.from(
      popupRef.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
    );
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' && buttons.length > 0) {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp' && buttons.length > 0) {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && openMenuId) {
      e.preventDefault();
      const mIdx = menus.findIndex((m) => m.id === openMenuId);
      if (mIdx >= 0) {
        const next = menus[(mIdx + (e.key === 'ArrowRight' ? 1 : -1) + menus.length) % menus.length];
        if (next) openMenuAt(next.id, menuRefs.current[next.id] ?? null);
      }
    }
  };

  const brandName = hostConfig.appName || t('app.defaultName');

  return (
    <header className="menu-bar">
      <div className="brand" aria-label={brandName}>
        <span className="brand-mark">
          <Icon name="brand" />
        </span>
        <b>{brandName}</b>
      </div>

      <button
        ref={compactRef}
        id="compact-menu"
        type="button"
        className="icon-button compact-menu"
        title={t('menu.mainMenu')}
        aria-label={t('menu.mainMenu')}
        aria-expanded={compactOpen}
        onClick={() => {
          setOpenMenuId(null);
          if (compactRef.current) {
            const rect = compactRef.current.getBoundingClientRect();
            setPopupPos({ left: Math.max(4, rect.left), top: rect.bottom + 3 });
          }
          setCompactOpen((v) => !v);
        }}
      >
        <Icon name="menu" />
      </button>

      <nav id="main-menu" aria-label={t('menu.mainMenu')}>
        {menus.map((menu) => {
          const isOpen = openMenuId === menu.id;
          return (
            <button
              key={menu.id}
              ref={(el) => {
                menuRefs.current[menu.id] = el;
              }}
              type="button"
              className="menu-item"
              data-menu={menu.id}
              aria-haspopup="menu"
              aria-expanded={isOpen}
              onClick={(e) => {
                if (isOpen) {
                  setOpenMenuId(null);
                } else {
                  openMenuAt(menu.id, e.currentTarget);
                }
              }}
              onPointerEnter={(e) => {
                if (openMenuId && openMenuId !== menu.id) {
                  openMenuAt(menu.id, e.currentTarget);
                }
              }}
            >
              {t(menu.labelKey)}
            </button>
          );
        })}
      </nav>

      <div className="top-controls">
        <button
          type="button"
          className="command-button"
          title={`${t('dialogs.commandPaletteTitle')} (Ctrl+K)`}
          onClick={() => setDialog({ kind: 'command-palette' })}
        >
          <Icon name="search" />
          <span className="cmd-label">{t('commands.commandPalette').replace(/…$/, '')}</span>
          <kbd>Ctrl K</kbd>
        </button>

        <div className="layout-buttons">
          <button
            id="left-toggle"
            type="button"
            className="icon-button"
            aria-label={t('rail.leftPanel')}
            title={`${t('rail.leftPanel')} (Ctrl+B)`}
            aria-expanded={Boolean(activeLeftPanel && leftOpen)}
            disabled={!activeLeftPanel}
            onClick={() => toggleSide('left')}
          >
            <Icon name="panelLeft" />
          </button>
          <button
            id="right-toggle"
            type="button"
            className="icon-button"
            aria-label={t('rail.rightPanel')}
            title={`${t('rail.rightPanel')} (Ctrl+Alt+B)`}
            aria-expanded={Boolean(activeRightPanel && rightOpen)}
            disabled={!activeRightPanel}
            onClick={() => toggleSide('right')}
          >
            <Icon name="panelRight" />
          </button>
        </div>
      </div>

      {(activeMenu || compactOpen) && (
        <div
          ref={popupRef}
          id="popup"
          className="popup"
          role="menu"
          style={{ left: popupPos.left, top: popupPos.top }}
          onKeyDown={handlePopupKeyDown}
        >
          {compactOpen &&
            menus.map((m) => (
              <button
                key={m.id}
                type="button"
                className="pop-entry"
                role="menuitem"
                onClick={() => openMenuAt(m.id, compactRef.current)}
              >
                <span>{t(m.labelKey)}</span>
                <small>▸</small>
              </button>
            ))}

          {activeMenu &&
            activeMenu.items.map((item, idx) => {
              if (!item) {
                return <hr key={`sep-${idx}`} />;
              }
              const registered = commands.get(item.id);
              const enabled = registered ? commands.canRun(item.id) : false;
              const checked = registered ? commands.isChecked(item.id) : false;
              const label = t(registered?.labelKey ?? item.labelKey);
              const shortcut = registered?.shortcut ?? item.shortcut;
              return (
                <button
                  key={`${item.id}-${idx}`}
                  type="button"
                  className="pop-entry"
                  role="menuitem"
                  disabled={!enabled}
                  onClick={() => {
                    setOpenMenuId(null);
                    setCompactOpen(false);
                    void commands.execute(item.id);
                  }}
                >
                  <span>{checked ? `✓  ${label}` : label}</span>
                  {shortcut && <small>{shortcut}</small>}
                </button>
              );
            })}
        </div>
      )}
    </header>
  );
};
