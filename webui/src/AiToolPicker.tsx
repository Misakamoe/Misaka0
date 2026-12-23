import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ErrorCode } from '../../shared/schemas';
import { aiConfigWriteTools, aiCoreTools, aiCrossSessionTools, aiDefaultTools } from '../../shared/schemas/ai';
import type { AiToolCatalog } from '../../shared/schemas/ai-admin';

export interface AiToolPickerState {
  catalog?: AiToolCatalog;
  loading: boolean;
  error?: ErrorCode;
  searchConfigured: boolean;
  configWriteEnabled?: boolean;
  crossSessionEnabled?: boolean;
  reload(): void;
}

const groupOrder = [
  'ai', 'search', 'memory', 'sandbox', 'skills', 'mcp',
  'remind', 'automation', 'weather', 'rate',
  'emby', 'sauce', 'rss', 'sticker', 'subconv',
  'shuo', 'relay', 'alias', 'core', 'other',
];
const coreIndex = new Map(aiCoreTools.map((tool, index) => [tool, index]));
const configWriteSet = new Set(aiConfigWriteTools);
const crossSessionSet = new Set(aiCrossSessionTools);
const isConfigReadTool = (toolId: string) => /(?:^|\.)(?:config|settings|provider)\.(?:get|schema)$/.test(toolId) || toolId === 'ai.admin.inspect';
function toolRank(toolId: string): number {
  const core = coreIndex.get(toolId);
  if (core !== undefined) return core;
  if (configWriteSet.has(toolId)) return 2000;
  if (isConfigReadTool(toolId)) return 1000;
  return 500;
}

interface AiToolSelectorProps {
  id: string;
  value: string[];
  onChange(tools: string[]): void;
  disabled?: boolean;
  state?: AiToolPickerState;
}

export function AiToolSelector({ id, value, onChange, disabled, state }: AiToolSelectorProps) {
  const limit = 128;
  const { t, i18n } = useTranslation();
  const [search, setSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const isGatedOff = (toolId: string) => Boolean(
    (state?.configWriteEnabled === false && configWriteSet.has(toolId))
    || (state?.crossSessionEnabled === false && crossSessionSet.has(toolId)),
  );
  const selected: string[] = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const activeSelected = selected.filter(toolId => !isGatedOff(toolId));
  const items = state?.catalog?.items ?? [];
  const locked = Boolean(disabled);
  const name = (tool: string) => t(`ai.toolPicker.names.${tool.replaceAll('.', '_')}`, { defaultValue: tool });
  const groupName = (group: string) => t(`ai.toolPicker.groups.${group}`, { defaultValue: t('ai.toolPicker.groups.other') });
  const needle = search.trim().toLocaleLowerCase(i18n.resolvedLanguage);
  const matches = (tool: string, group = '') => `${name(tool)} ${tool} ${groupName(group)}`.toLocaleLowerCase(i18n.resolvedLanguage).includes(needle);
  const filtered = items.filter(item => (!selectedOnly || activeSelected.includes(item.id)) && matches(item.id, item.group));
  const groups = [...new Set(filtered.map(item => item.group))].sort((left, right) => {
    const rank = (group: string) => groupOrder.includes(group) ? groupOrder.indexOf(group) : groupOrder.length;
    return rank(left) - rank(right) || left.localeCompare(right);
  });
  const known = new Set(items.map(item => item.id));
  const unknown = selected.filter(item => !known.has(item) && matches(item));
  const defaults = aiDefaultTools.filter(tool => !isGatedOff(tool) && (known.size ? known.has(tool) : true)).slice(0, limit);
  const corePreset = aiCoreTools.filter(tool => !isGatedOff(tool) && (known.size ? known.has(tool) : true)).slice(0, limit);
  const isDefault = activeSelected.length === defaults.length && defaults.every(tool => activeSelected.includes(tool));
  const isCoreOnly = activeSelected.length === corePreset.length && corePreset.every(tool => activeSelected.includes(tool));
  function toggle(tool: string, checked: boolean) {
    if (locked || isGatedOff(tool)) return;
    if (!checked) onChange(selected.filter(item => item !== tool));
    else if (!state?.loading && !state?.error && known.has(tool) && !selected.includes(tool) && selected.length < limit) onChange([...selected, tool]);
  }
  function toggleGroup(groupIds: string[], checked: boolean) {
    if (locked) return;
    const controllable = groupIds.filter(toolId => !isGatedOff(toolId));
    if (!controllable.length) return;
    if (!checked) {
      const drop = new Set(controllable);
      onChange(selected.filter(item => !drop.has(item)));
      return;
    }
    if (state?.loading || state?.error) return;
    const next = [...selected];
    for (const toolId of controllable) {
      if (next.length >= limit) break;
      if (known.has(toolId) && !next.includes(toolId)) next.push(toolId);
    }
    if (next.length !== selected.length) onChange(next);
  }
  function toggleExpand(group: string) {
    setExpanded(current => ({ ...current, [group]: !current[group] }));
  }
  return <fieldset id={id} className="ai-tool-picker" disabled={locked} aria-describedby={`${id}-help ${id}-count`}>
    <legend>{t('ai.toolPicker.title')}</legend>
    <p id={`${id}-help`} className="help">{t('ai.toolPicker.help')}</p>
    <div className="ai-tool-search">
      <div><label htmlFor={`${id}-search`}>{t('ai.toolPicker.search')}</label>
        <input id={`${id}-search`} type="search" value={search} onChange={event => setSearch(event.target.value)} autoComplete="off" /></div>
      <button type="button" disabled={locked || state?.loading || !state} onClick={() => state?.reload()}>{t('ai.toolPicker.reload')}</button>
    </div>
    <div className="ai-tool-selection">
      <label><input type="checkbox" checked={selectedOnly} onChange={event => setSelectedOnly(event.target.checked)} />{t('ai.toolPicker.selectedOnly')}</label>
      <span id={`${id}-count`} className="help" aria-live="polite">{t('ai.toolPicker.selected', { selected: activeSelected.length, limit })}</span>
      <div className="ai-tool-quick-actions">
        <button type="button" disabled={locked || Boolean(state?.loading || state?.error) || isCoreOnly} onClick={() => onChange(corePreset)}>{t('ai.toolPicker.selectCore')}</button>
        <button type="button" disabled={locked || Boolean(state?.loading || state?.error) || isDefault} onClick={() => onChange(defaults)}>{t('ai.toolPicker.resetDefaults')}</button>
        <button type="button" disabled={locked || activeSelected.length === 0} onClick={() => onChange([])}>{t('ai.toolPicker.clearAll')}</button>
      </div>
    </div>
    {selected.length >= limit && <p className="help">{t('ai.toolPicker.atLimit', { limit })}</p>}
    {state?.loading && <p role="status" className="help">{t('ai.toolPicker.loading')}</p>}
    {state?.error && <p role="alert" className="notice error">{t('ai.toolPicker.loadFailed')} {t(`common:errors.${state.error}`)}</p>}
    <div className="ai-tool-groups">
      {unknown.length > 0 && <section className="ai-tool-group" aria-labelledby={`${id}-unknown`}>
        <div className="ai-tool-group-head">
          <div className="ai-tool-group-trigger static">
            <span id={`${id}-unknown`} className="ai-tool-group-title">{t(state?.catalog ? 'ai.toolPicker.unknown' : 'ai.toolPicker.saved')}</span>
            <span className="ai-tool-group-count">{unknown.length}</span>
          </div>
        </div>
        <div className="ai-tool-group-body">
          <p className="help">{t(state?.catalog ? 'ai.toolPicker.unknownHelp' : 'ai.toolPicker.savedHelp')}</p>
          {unknown.map(tool => <label key={tool} className="ai-tool-option">
            <input type="checkbox" aria-label={name(tool)} checked onChange={event => toggle(tool, event.target.checked)} />
            <span><span className="ai-tool-name">{name(tool)}</span><code>{tool}</code></span>
          </label>)}
        </div>
      </section>}
      {groups.map(group => {
        const groupItems = filtered
          .filter(item => item.group === group)
          .sort((left, right) => toolRank(left.id) - toolRank(right.id) || left.id.localeCompare(right.id));
        const groupIds = groupItems.map(item => item.id);
        const controllableIds = groupIds.filter(toolId => !isGatedOff(toolId));
        const hasConfigWrite = groupItems.some(item => configWriteSet.has(item.id));
        const selectedCount = controllableIds.filter(toolId => activeSelected.includes(toolId)).length;
        const allSelected = controllableIds.length > 0 && selectedCount === controllableIds.length;
        const partial = selectedCount > 0 && !allSelected;
        const isOpen = Boolean(needle) || Boolean(expanded[group]);
        const canEnable = !state?.loading && !state?.error && selected.length < limit && controllableIds.length > 0;
        return <section key={group} className={`ai-tool-group${isOpen ? ' is-open' : ''}`} aria-labelledby={`${id}-group-${group}`}>
          <div className="ai-tool-group-head">
            <button type="button" className="ai-tool-group-trigger" aria-expanded={isOpen} onClick={() => toggleExpand(group)}>
              <svg className="ai-tool-group-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 3.5L10.5 8L6 12.5" />
              </svg>
              <span id={`${id}-group-${group}`} className="ai-tool-group-title">{groupName(group)}</span>
              <span className={`ai-tool-group-count${selectedCount > 0 ? ' active' : ''}`}>{selectedCount}/{groupItems.length}</span>
            </button>
            <input
              type="checkbox"
              className="ai-tool-group-switch"
              aria-label={groupName(group)}
              checked={allSelected}
              data-partial={partial ? 'true' : undefined}
              disabled={locked || controllableIds.length === 0 || (!allSelected && !canEnable)}
              onChange={event => toggleGroup(groupIds, event.target.checked)}
            />
          </div>
          {isOpen && <div className="ai-tool-group-body">
            {group === 'search' && !state?.searchConfigured && <p className="help">{t('ai.toolPicker.searchSetup')}</p>}
            {['skills', 'mcp'].includes(group) && <p className="help">{t('ai.toolPicker.extensionSetup')}</p>}
            {group === 'ai' && state?.crossSessionEnabled === false && <p className="help">{t('ai.toolPicker.crossSessionSetup')}</p>}
            {hasConfigWrite && state?.configWriteEnabled === false && <p className="help">{t('ai.toolPicker.configWriteSetup')}</p>}
            {groupItems.map(item => {
              const gatedOff = isGatedOff(item.id);
              const checked = !gatedOff && selected.includes(item.id);
              const isCore = coreIndex.has(item.id);
              const isConfigWrite = configWriteSet.has(item.id);
              return <label key={item.id} className="ai-tool-option" data-effect={item.effect}>
                <input type="checkbox" aria-label={name(item.id)} aria-describedby={`${id}-${item.id}-details`} checked={checked}
                  disabled={locked || gatedOff || !checked && (state?.loading || Boolean(state?.error) || selected.length >= limit)} onChange={event => toggle(item.id, event.target.checked)} />
                <span><span className="ai-tool-name">{name(item.id)}</span><span id={`${id}-${item.id}-details`} className="ai-tool-details">
                  <code>{item.id}</code><span className="ai-tool-badges">
                    {gatedOff && <span>{t('ai.toolPicker.badges.gatedOff')}</span>}
                    {!gatedOff && isCore && <span>{t('ai.toolPicker.badges.core')}</span>}
                    {isConfigWrite && <span>{t('ai.toolPicker.badges.configWrite')}</span>}
                    <span>{t(`ai.toolPicker.effects.${item.effect}`)}</span>
                    <span>{t(item.scopes.length > 1 ? 'ai.toolPicker.scopes.both' : `ai.toolPicker.scopes.${item.scopes[0]}`)}</span>
                    {item.permission !== 'any' && <span>{t(`ai.toolPicker.permissions.${item.permission}`)}</span>}
                    {item.approval !== 'none' && <span>{t(`ai.toolPicker.approvals.${item.approval}`)}</span>}
                  </span></span></span>
              </label>;
            })}
          </div>}
        </section>;
      })}
      {!state?.loading && !state?.error && !filtered.length && !unknown.length && <p className="help">{t(needle || selectedOnly ? 'ai.toolPicker.noMatches' : 'ai.toolPicker.empty')}</p>}
    </div>
  </fieldset>;
}
