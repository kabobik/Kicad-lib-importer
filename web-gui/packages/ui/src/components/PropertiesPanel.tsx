import React, { useEffect, useState } from 'react';
import type { PropertyField, PropertyGroup, PropertyTargetKind } from '@kicad-web-gui/protocol';
import { useLayoutStore, useWorkspaceStore } from '@kicad-web-gui/core';
import { Icon, type IconName } from './Icons';
import { PanelHeader, useI18n, useWorkbench } from '../workbench-context';

const TOOL_PARAM_LABEL_KEYS: Record<string, string> = {
  activeLayerId: 'properties.toolParam.activeLayerId',
  trackWidthMm: 'properties.toolParam.trackWidthMm',
  viaDiameterMm: 'properties.toolParam.viaDiameterMm',
  viaDrillMm: 'properties.toolParam.viaDrillMm',
  routerMode: 'properties.toolParam.routerMode',
  lineWidthMm: 'properties.toolParam.lineWidthMm',
  gridStepMm: 'properties.toolParam.gridStepMm',
  gridVisible: 'properties.toolParam.gridVisible',
  padType: 'properties.toolParam.padType',
  padShape: 'properties.toolParam.padShape',
  padSizeXMm: 'properties.toolParam.padSizeXMm',
  padSizeYMm: 'properties.toolParam.padSizeYMm',
  padDrillMm: 'properties.toolParam.padDrillMm',
  padRoundRectRatio: 'properties.toolParam.padRoundRectRatio',
  wireAngleMode: 'properties.toolParam.wireAngleMode',
  defaultTextSizeMm: 'properties.toolParam.defaultTextSizeMm',
  pinLengthMm: 'properties.toolParam.pinLengthMm',
  pinNameSizeMm: 'properties.toolParam.pinNameSizeMm',
  pinNumberSizeMm: 'properties.toolParam.pinNumberSizeMm',
  snapToGrid: 'properties.toolParam.snapToGrid',
  wireWidthMm: 'properties.toolParam.wireWidthMm',
};

const TOOL_PARAM_CHOICE_KEYS: Record<string, string> = {
  highlight: 'properties.toolChoice.highlight',
  shove: 'properties.toolChoice.shove',
  walkaround: 'properties.toolChoice.walkaround',
  smd: 'properties.toolChoice.smd',
  thru_hole: 'properties.toolChoice.thru_hole',
  np_thru_hole: 'properties.toolChoice.np_thru_hole',
  rect: 'properties.toolChoice.rect',
  roundrect: 'properties.toolChoice.roundrect',
  circle: 'properties.toolChoice.circle',
  oval: 'properties.toolChoice.oval',
  '90': 'properties.toolChoice.90',
  '45': 'properties.toolChoice.45',
  free: 'properties.toolChoice.free',
};

function mapIconKind(iconKind?: string): IconName {
  if (!iconKind) return 'sym';
  const k = iconKind.toLowerCase();
  if (k === 'pcb' || k === 'board') return 'board';
  if (k === 'sch') return 'sch';
  if (k === 'sym') return 'sym';
  if (k === 'fp' || k === 'footprint') return 'fp';
  if (k === 'pad') return 'pad';
  if (k === 'via') return 'via';
  if (k === 'pin') return 'pin';
  if (k === 'line' || k === 'track' || k === 'wire') return 'route';
  if (k === 'rect') return 'rect';
  if (k === 'circle') return 'circle';
  if (k === 'text' || k === 'field') return 'text';
  if (k === 'label') return 'label';
  if (k === 'zone') return 'zone';
  if (k === 'place') return 'place';
  if (k === 'measure') return 'ruler';
  if (k === 'pan') return 'hand';
  if (k === 'select') return 'cursor';
  return 'sym';
}

export const PropertiesPanel: React.FC = () => {
  const { t } = useI18n();
  const {
    activeTab,
    activeEngine,
    engineState,
    setPreferredPropertyTarget,
    refreshEngineSnapshot,
  } = useWorkbench();

  const sideOf = useLayoutStore((s) => s.sideOf);
  const openPanel = useLayoutStore((s) => s.openPanel);
  const projects = useWorkspaceStore((s) => s.projects);

  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const ctx = engineState.propertyContext;

  useEffect(() => {
    setDrafts({});
  }, [ctx, activeTab?.id]);

  const groupHeading = (group: PropertyGroup): string => {
    if (group.id === 'properties') return t('properties.groupProperties');
    if (group.id === 'userFields') return t('properties.groupUserFields');
    if (group.id === 'position') return t('properties.groupPosition');
    if (group.id === 'attributes') return t('properties.groupAttributes');
    if (group.id === 'document') return t('properties.document');
    if (group.id === 'tool') return t('properties.toolParameters');
    return group.label;
  };

  const fieldLabel = (field: PropertyField): string => {
    if (ctx?.target === 'tool') {
      const key = TOOL_PARAM_LABEL_KEYS[field.id];
      if (key) {
        const translated = t(key);
        if (translated !== key) return translated;
      }
    }
    if (field.id === 'ref' && field.label === 'Reference') return t('properties.designator');
    if (field.id === 'ref' && field.label === 'Pad Number') return t('properties.padNumber');
    if (field.id === 'value') return t('properties.value');
    if (field.id === 'footprint') return t('properties.footprint');
    if (field.id === 'x') return t('properties.x');
    if (field.id === 'y') return t('properties.y');
    if (field.id === 'angle') return t('properties.angle');
    return field.label;
  };

  const choiceLabel = (field: PropertyField, choice: { value: string; label: string }): string => {
    if (ctx?.target === 'tool' && field.id !== 'activeLayerId') {
      const key = TOOL_PARAM_CHOICE_KEYS[choice.value];
      if (key) {
        const translated = t(key);
        if (translated !== key) return translated;
      }
    }
    return choice.label;
  };

  const commitField = async (field: PropertyField, nextValue: unknown) => {
    if (!activeEngine || !ctx || field.readonly) return;
    if (ctx.target === 'tool') {
      await activeEngine.setToolParam(field.id, nextValue);
      await refreshEngineSnapshot('tool');
      return;
    }
    await activeEngine.setProperty(field.id, nextValue, ctx.target);
    await refreshEngineSnapshot(ctx.target);
  };

  const renderTextOrNumberField = (field: PropertyField, compact = false) => {
    const key = `${ctx?.target ?? 'sel'}:${field.id}`;
    const strVal =
      drafts[key] !== undefined
        ? drafts[key]
        : field.mixed
          ? ''
          : String(field.value ?? '');
    const isNumeric = field.kind === 'number' || field.kind === 'unit';
    const label = fieldLabel(field);

    const inputEl = (
      <input
        className="prop-input"
        type={isNumeric ? 'number' : 'text'}
        step={isNumeric ? (field.step ?? 'any') : undefined}
        min={isNumeric ? field.min : undefined}
        max={isNumeric ? field.max : undefined}
        readOnly={field.readonly}
        placeholder={field.mixed ? t('properties.mixedValues') : undefined}
        aria-label={label}
        value={strVal}
        onChange={(e) => {
          const val = e.target.value;
          setDrafts((prev) => ({ ...prev, [key]: val }));
        }}
        onBlur={(e) => {
          const raw = e.target.value;
          if (field.mixed && raw === '') return;
          if (isNumeric) {
            const num = Number(raw);
            if (!Number.isFinite(num) || raw.trim() === '') {
              setDrafts((prev) => {
                const next = { ...prev };
                delete next[key];
                return next;
              });
              return;
            }
            if (num !== field.value || field.mixed) {
              void commitField(field, num);
            }
          } else if (raw !== String(field.value ?? '') || field.mixed) {
            void commitField(field, raw);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur();
          }
        }}
      />
    );

    if (field.kind === 'footprint') {
      return (
        <label key={field.id} className="prop-label">
          <span>{label}</span>
          <div className="prop-footprint-box">
            <Icon name="fp" />
            <input
              type="text"
              readOnly={field.readonly}
              placeholder={field.mixed ? t('properties.mixedValues') : undefined}
              aria-label={label}
              value={strVal}
              onChange={(e) => {
                const val = e.target.value;
                setDrafts((prev) => ({ ...prev, [key]: val }));
              }}
              onBlur={(e) => {
                const raw = e.target.value;
                if (field.mixed && raw === '') return;
                if (raw !== String(field.value ?? '') || field.mixed) {
                  void commitField(field, raw);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
            <button
              type="button"
              className="quiet icon-button"
              title={t('library.title')}
              aria-label={t('library.title')}
              onClick={() => openPanel('library', true)}
            >
              <Icon name="library" />
            </button>
          </div>
        </label>
      );
    }

    if (field.unit) {
      if (compact) {
        return (
          <label key={field.id}>
            <span>{label}</span>
            <span className="field">
              {inputEl}
              <em>{field.unit}</em>
            </span>
          </label>
        );
      }
      return (
        <label key={field.id} className="prop-label">
          <span>{label}</span>
          <span className="field">
            {inputEl}
            <em>{field.unit}</em>
          </span>
        </label>
      );
    }

    return (
      <label key={field.id} className="prop-label">
        <span>{label}</span>
        {inputEl}
      </label>
    );
  };

  const renderField = (field: PropertyField) => {
    if (field.kind === 'boolean') {
      return (
        <label key={field.id} className="prop-checkbox">
          <input
            type="checkbox"
            checked={Boolean(field.value)}
            ref={(el) => {
              if (el) el.indeterminate = Boolean(field.mixed);
            }}
            disabled={field.readonly}
            onChange={(e) => void commitField(field, e.target.checked)}
          />
          <span>
            {fieldLabel(field)}
            {field.mixed ? ` (${t('properties.mixedValues')})` : ''}
          </span>
        </label>
      );
    }

    if (field.kind === 'enum') {
      const choices = field.choices ?? [];
      return (
        <label key={field.id} className="prop-label">
          <span>{fieldLabel(field)}</span>
          <select
            className="prop-input"
            value={field.mixed ? '__mixed__' : String(field.value ?? '')}
            disabled={field.readonly}
            onChange={(e) => {
              if (e.target.value !== '__mixed__') {
                void commitField(field, e.target.value);
              }
            }}
          >
            {field.mixed && (
              <option value="__mixed__" disabled>
                {t('properties.mixedValues')}
              </option>
            )}
            {choices.map((c) => (
              <option key={c.value} value={c.value}>
                {choiceLabel(field, c)}
              </option>
            ))}
          </select>
        </label>
      );
    }

    if (field.kind === 'color') {
      return (
        <label key={field.id} className="prop-inline">
          <span>{fieldLabel(field)}</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <input
              type="color"
              className="net-color-input"
              value={String(field.value || '#81e1bf')}
              disabled={field.readonly}
              onChange={(e) => void commitField(field, e.target.value)}
            />
            <code>{String(field.value || '')}</code>
          </span>
        </label>
      );
    }

    if (field.kind === 'action') {
      return (
        <button
          key={field.id}
          type="button"
          className="prop-action-btn"
          onClick={() => {
            if (activeEngine) {
              void activeEngine.runAction(field.actionId || field.id);
            }
          }}
        >
          {fieldLabel(field)}
        </button>
      );
    }

    return renderTextOrNumberField(field);
  };

  const renderGroup = (group: PropertyGroup) => {
    if (group.id === 'position') {
      const xField = group.fields.find((f) => f.id === 'x');
      const yField = group.fields.find((f) => f.id === 'y');
      const rest = group.fields.filter((f) => f.id !== 'x' && f.id !== 'y');

      return (
        <section key={group.id} className="prop-section">
          <h3 className="prop-heading">{groupHeading(group)}</h3>
          {xField && yField && (
            <div className="prop-pair">
              {renderTextOrNumberField(xField, true)}
              {renderTextOrNumberField(yField, true)}
            </div>
          )}
          {(!xField || !yField) && xField && renderField(xField)}
          {(!xField || !yField) && yField && renderField(yField)}
          {rest.map((f) => renderField(f))}
        </section>
      );
    }

    return (
      <section key={group.id} className="prop-section">
        <h3 className="prop-heading">{groupHeading(group)}</h3>
        {group.fields.map((f) => renderField(f))}
      </section>
    );
  };

  const switchTarget = async (target: PropertyTargetKind) => {
    setPreferredPropertyTarget(target);
    await refreshEngineSnapshot(target);
  };

  const activeProject = activeTab ? projects.get(activeTab.projectId) : null;

  return (
    <aside
      id="inspector"
      data-panel="properties"
      data-side={sideOf.properties}
      aria-label={t('properties.title')}
    >
      <PanelHeader panelId="properties" title={t('properties.title')} />

      <div id="inspector-body">
        {!activeTab ? (
          <p className="helper">{t('properties.noDocument')}</p>
        ) : !ctx ? (
          <dl className="file-info prop-section">
            <dt>{t('properties.project')}</dt>
            <dd>{activeProject?.descriptor.name ?? activeTab.projectId}</dd>
            <dt>{t('properties.editor')}</dt>
            <dd>{t(`editors.${activeTab.kind}`)}</dd>
            <dt>{t('properties.path')}</dt>
            <dd>{activeTab.path}</dd>
          </dl>
        ) : (
          <React.Fragment>
            <div className="prop-context">
              {ctx.alternateTargets.length > 1 && (
                <div className="prop-context-crumbs">
                  {ctx.alternateTargets.map((alt, idx) => (
                    <React.Fragment key={alt.target}>
                      {idx > 0 && <Icon name="chevronRight" />}
                      <button
                        type="button"
                        className={`prop-context-link${ctx.target === alt.target ? ' active' : ''}`}
                        onClick={() => void switchTarget(alt.target)}
                      >
                        {alt.label}
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              )}

              <select
                id="property-scope"
                aria-label={t('properties.contextLabel')}
                value={ctx.target}
                onChange={(e) => void switchTarget(e.target.value as PropertyTargetKind)}
              >
                {ctx.alternateTargets.length > 0 ? (
                  ctx.alternateTargets.map((alt) => (
                    <option key={alt.target} value={alt.target}>
                      {alt.label}
                    </option>
                  ))
                ) : (
                  <option value={ctx.target}>{ctx.title}</option>
                )}
              </select>
            </div>

            <div className="selection-card">
              <span className="selection-icon">
                <Icon name={mapIconKind(ctx.iconKind)} />
              </span>
              <div>
                <strong>{ctx.title}</strong>
                {ctx.subtitle && <small>{ctx.subtitle}</small>}
              </div>
            </div>

            {ctx.groups.map((group) => renderGroup(group))}
          </React.Fragment>
        )}
      </div>
    </aside>
  );
};
