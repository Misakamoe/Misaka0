import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NumberInput } from './NumberInput';
import { supportedLocales, type Confirmation, type GroupPage, type Locale } from '../../shared/schemas';
import type { AliasSnapshot } from '../../shared/schemas/alias';
import type { ModerationSettings, ModerationSnapshot } from '../../shared/schemas/moderation';
import type { RelayBlockedList, RelayContactList, RelayHistory, RelayOwnerContact, RelaySettings } from '../../shared/schemas/relay';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import type { RssList, RssRecommendations, RssSubscriptionView } from '../../shared/schemas/rss';
import type { ShuoSettings, ShuoSettingsSnapshot } from '../../shared/schemas/shuo';
import {
  subconvBooleanFields, subconvPresets, subconvTargets, subconvTriStateFields,
  type SubconvSettings, type SubconvSnapshot,
} from '../../shared/schemas/subconv';
import type { RateProviderConfig } from '../../shared/schemas/rate';
import type { RemindList, RemindSchedule, RemindView } from '../../shared/schemas/remind';
import type { EmbyConfigView, EmbyTestResult } from '../../shared/schemas/emby';
import type { SauceConfigView, SauceEngineMode } from '../../shared/schemas/sauce';
import { MailPanel } from './MailPanel';
import type { WeatherLocation, WeatherProviderConfig } from '../../shared/schemas/weather';
import { action, ApiError, authorizedGroups, errorCode, query } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingGate } from './LoadingSkeleton';
import { ModalDialog } from './ModalDialog';
import { SecretClearButton } from './SecretClearButton';
import { SubpageHeader, SubpageHostProvider, SubpageStack, useSubpageHost } from './Subpage';
import { TransientStatus } from './TransientStatus';
import { MiuixDateTimePicker } from './MiuixDateTimePicker';
import { MiuixSelect } from './MiuixSelect';

const commonCommands = ['start', 'help', 'stats', 'settings', 'rss', 'rate', 'weather', 'forecast', 'sticker', 'subconv', 'contact', 'shuo', 'mod', 'report', 'remind', 'emby', 'sauce', 'mail', 'ai', 'alias', 'commands', 'id', 'webui'];

function splitKeywords(text: string): string[] {
  return [...new Set(text.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean))].slice(0, 20);
}

function useActionState() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [errorFields, setErrorFields] = useState<string[]>();
  const [saved, setSaved] = useState(false);

  const run = useCallback(async (work: () => Promise<void>, options: { markSaved?: boolean; onError?: (failure: unknown) => void } = {}) => {
    setBusy(true); setError(undefined); setErrorFields(undefined);
    if (options.markSaved !== false) setSaved(false);
    try {
      await work();
      if (options.markSaved !== false) setSaved(true);
    } catch (failure) {
      setError(errorCode(failure));
      setErrorFields(failure instanceof ApiError && failure.fields?.length ? failure.fields : undefined);
      options.onError?.(failure);
    } finally {
      setBusy(false);
    }
  }, []);

  return { busy, error, errorFields, saved, setError, setSaved, run };
}

function PanelHeader({ title, description, error, errorFields, saved }: { title: string; description: string; error?: string; errorFields?: string[]; saved?: boolean }) {
  const { t } = useTranslation();
  return <>
    <h2>{title}</h2>
    <p className="help">{description}</p>
    {error && <TransientStatus variant="error">{t(`common:errors.${error}`)}{errorFields?.length ? ` (${errorFields.join(', ')})` : ''}</TransientStatus>}
    {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}
  </>;
}

function SaveFooter({ dirty, busy, left }: { dirty: boolean; busy: boolean; left?: ReactNode }) {
  const { t } = useTranslation();
  return <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
    <span className="help">{dirty ? t('state.unsaved') : ''}</span>
    <div className="ai-pill-row">
      {left}
      <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
    </div>
  </div>;
}

function ProviderSourceBadge({ source }: { source: 'saved' | 'env' | 'none' }) {
  const { t } = useTranslation();
  return <span className={`state-badge ${source === 'none' ? '' : 'state-running'}`}>{t(`moduleConfig.providerSource.${source}`)}</span>;
}

function ProviderKeyField({
  id, label, source, value, placeholder, help, busy, full, password = true, maxLength, autoDisableNote = false, onChange, onClear,
}: {
  id: string; label: string; source: 'saved' | 'env' | 'none'; value: string; placeholder: string;
  help?: string; busy: boolean; full?: boolean; password?: boolean; maxLength?: number;
  autoDisableNote?: boolean; onChange(value: string): void; onClear?(): void;
}) {
  return <div className={full ? 'full' : undefined}>
    <label className="field-label-row" htmlFor={id}>
      <span>{label}</span>
      <ProviderSourceBadge source={source} />
    </label>
    <div className="ai-pill-row secret-input-row">
      <input id={id} type={password ? 'password' : 'text'} autoComplete={password ? 'new-password' : undefined}
        maxLength={maxLength} value={value} disabled={busy}
        placeholder={placeholder}
        onChange={event => onChange(event.target.value)} />
      {onClear && source === 'saved' && !value && (
        <SecretClearButton
          fieldLabel={label}
          disabled={busy}
          autoDisableNote={autoDisableNote}
          onConfirm={onClear}
        />
      )}
    </div>
    {help && <p className="help">{help}</p>}
  </div>;
}

function AliasConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [data, setData] = useState<AliasSnapshot>();
  const [command, setCommand] = useState('weather');
  const [alias, setAlias] = useState('');
  const [deletingAlias, setDeletingAlias] = useState<{ cmd: string; name: string }>();
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const load = useCallback(async () => {
    setError(undefined);
    try { setData(await query<AliasSnapshot>('/api/alias')); }
    catch (failure) { setError(errorCode(failure)); }
  }, [setError]);
  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const addAlias = (event: React.FormEvent) => {
    event.preventDefault();
    if (!data || busy || !alias.trim()) return;
    void run(async () => {
      await query('/api/alias/add', 'POST', { command: command.trim(), alias: alias.trim(), revision: data.revision });
      setAlias(''); onDirty(false); await load();
    });
  };

  const removeAlias = (cmd: string, name: string) => {
    if (!data || busy) return;
    void run(async () => {
      await query('/api/alias/remove', 'POST', { command: cmd, alias: name, revision: data.revision });
      await load();
    });
  };

  if (!data) return <LoadingGate error={error} onRetry={() => void load()} />;
  const entries = Object.entries(data.aliases).filter(([, list]) => list.length > 0);
  return <section className="ai-panel">
    <PanelHeader title={t('modules.aliasName')} description={t('modules.aliasDescription')} error={error} saved={saved} />
    <form className="ai-form-grid" onSubmit={addAlias}>
      <div>
        <label htmlFor="alias-command">{t('moduleConfig.alias.command')}</label>
        <MiuixSelect id="alias-command" value={command} disabled={busy}
          options={commonCommands.map(cmd => ({ value: cmd, label: `/${cmd}` }))}
          onChange={setCommand} />
      </div>
      <div>
        <label htmlFor="alias-name">{t('moduleConfig.alias.name')}</label>
        <input id="alias-name" value={alias} disabled={busy} placeholder="tq" onChange={event => { setAlias(event.target.value); onDirty(Boolean(event.target.value.trim())); setSaved(false); }} />
      </div>
      <div className="full"><button type="submit" className="primary" disabled={busy || !alias.trim()}>{t('moduleConfig.alias.add')}</button></div>
    </form>
    {entries.length ? <div className="table-scroll"><table>
      <thead><tr><th>{t('moduleConfig.alias.command')}</th><th>{t('moduleConfig.alias.aliases')}</th></tr></thead>
      <tbody>{entries.map(([cmd, list]) => <tr key={cmd}>
        <th scope="row"><code>/{cmd}</code></th>
        <td><div className="ai-pill-row">{list.map(item => <button key={item} type="button" className="text-button" disabled={busy} onClick={() => setDeletingAlias({ cmd, name: item })}>/{item} <span className="danger-glyph" aria-hidden="true">×</span></button>)}</div></td>
      </tr>)}</tbody>
    </table></div> : <p className="help">{t('moduleConfig.alias.empty')}</p>}
    {deletingAlias && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('common:actions.delete')}
      danger
      busy={busy}
      onCancel={() => setDeletingAlias(undefined)}
      onConfirm={() => { const target = deletingAlias; setDeletingAlias(undefined); removeAlias(target.cmd, target.name); }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: `/${deletingAlias.name} → /${deletingAlias.cmd}` })}</p>
    </ConfirmDialog>}
  </section>;
}

function RssConfig({ onDirty, isAdmin = true }: { onDirty(dirty: boolean): void; isAdmin?: boolean }) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<GroupPage['items']>([]);
  const [targetChatId, setTargetChatId] = useState<number | undefined>(undefined);
  const [page, setPage] = useState(0);
  const [data, setData] = useState<RssList>();
  const [recs, setRecs] = useState<RssRecommendations['items']>([]);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [silent, setSilent] = useState(true);
  const [includeText, setIncludeText] = useState('');
  const [excludeText, setExcludeText] = useState('');
  const [editing, setEditing] = useState<RssSubscriptionView>();
  const [deletingFeed, setDeletingFeed] = useState<RssSubscriptionView>();
  const [editInclude, setEditInclude] = useState('');
  const [editExclude, setEditExclude] = useState('');
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    void (async () => {
      try {
        const list = await authorizedGroups();
        if (active) setGroups(list);
      } catch {}
    })();
    return () => { active = false; };
  }, [isAdmin]);

  const chatParam = targetChatId !== undefined ? `&chatId=${targetChatId}` : '';
  const chatBody = targetChatId !== undefined ? { chatId: targetChatId } : {};

  const load = useCallback(async (targetPage = page) => {
    setError(undefined);
    try {
      const [list, recommended] = await Promise.all([
        query<RssList>(`/api/rss?page=${targetPage}${chatParam}`),
        query<RssRecommendations>(`/api/rss/recommendations${targetChatId !== undefined ? `?chatId=${targetChatId}` : ''}`).catch(() => ({ items: [] })),
      ]);
      setData(list); setRecs(recommended.items);
    } catch (failure) { setError(errorCode(failure)); }
  }, [page, chatParam, targetChatId, setError]);
  useEffect(() => { void load(page); }, [page, load]);
  useEffect(() => { onDirty(Boolean(url.trim() || title.trim() || includeText.trim() || excludeText.trim())); }, [url, title, includeText, excludeText, onDirty]);

  const quickAdd = (feedUrl: string) => {
    if (busy) return;
    void run(async () => { await query('/api/rss', 'POST', { url: feedUrl, silent, ...chatBody }); await load(0); setPage(0); });
  };

  const addFeed = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !url.trim()) return;
    const include = splitKeywords(includeText); const exclude = splitKeywords(excludeText);
    void run(async () => {
      await query('/api/rss', 'POST', {
        url: url.trim(), ...(title.trim() ? { title: title.trim() } : {}), silent,
        ...(include.length || exclude.length ? { filters: { include, exclude } } : {}),
        ...chatBody,
      });
      setUrl(''); setTitle(''); setIncludeText(''); setExcludeText('');
      await load(0); setPage(0);
    });
  };

  const toggleField = (item: RssSubscriptionView, patch: { paused?: boolean; silent?: boolean }) => {
    if (busy) return;
    void run(async () => { await query('/api/rss', 'PUT', { id: item.id, revision: item.revision, ...patch, ...chatBody }); await load(page); });
  };

  const saveFilters = (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing || busy) return;
    const include = splitKeywords(editInclude); const exclude = splitKeywords(editExclude);
    void run(async () => {
      await query('/api/rss', 'PUT', { id: editing.id, revision: editing.revision, filters: include.length || exclude.length ? { include, exclude } : null, ...chatBody });
      setEditing(undefined); await load(page);
    });
  };

  const removeFeed = (item: RssSubscriptionView) => {
    if (busy) return;
    void run(async () => {
      await query('/api/rss/remove', 'POST', { id: item.id, revision: item.revision, ...chatBody });
      if (editing?.id === item.id) setEditing(undefined);
      await load(page);
    });
  };

  if (!data) return <LoadingGate error={error} onRetry={() => void load(page)} />;
  return <section className="ai-panel">
    <PanelHeader title={t('rss.name')} description={t('moduleConfig.rss.help')} error={error} saved={saved} />
    {groups.length > 0 && <div style={{ marginBottom: 16 }}>
      <label htmlFor="rss-target">{t('moduleConfig.rss.target')}</label>
      <MiuixSelect id="rss-target" value={targetChatId !== undefined ? String(targetChatId) : ''} disabled={busy}
        options={[
          { value: '', label: t('moduleConfig.rss.targetPrivate') },
          ...groups.map(group => ({ value: String(group.id), label: `${group.title || group.id} (${group.id})` })),
        ]}
        onChange={value => {
          const next = value ? Number(value) : undefined;
          setTargetChatId(next);
          setPage(0);
          setEditing(undefined);
          setSaved(false);
        }} />
    </div>}
    <form className="ai-form-grid" onSubmit={addFeed}>
      <div className="full">
        <label htmlFor="rss-url">{t('moduleConfig.rss.url')}</label>
        <input id="rss-url" type="url" value={url} disabled={busy} placeholder="https://example.com/feed.xml" onChange={event => { setUrl(event.target.value); onDirty(Boolean(event.target.value.trim())); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="rss-title">{t('moduleConfig.rss.title')}</label>
        <input id="rss-title" value={title} disabled={busy} onChange={event => setTitle(event.target.value)} />
      </div>
      <div className="ai-check-row" style={{ alignSelf: 'end' }}>
        <label><input type="checkbox" checked={silent} disabled={busy} onChange={event => setSilent(event.target.checked)} />{t('moduleConfig.rss.silent')}</label>
      </div>
      <div><label htmlFor="rss-inc">{t('moduleConfig.rss.include')}</label><input id="rss-inc" value={includeText} disabled={busy} placeholder="AI, Release" onChange={event => setIncludeText(event.target.value)} /></div>
      <div><label htmlFor="rss-exc">{t('moduleConfig.rss.exclude')}</label><input id="rss-exc" value={excludeText} disabled={busy} placeholder="广告, 推广" onChange={event => setExcludeText(event.target.value)} /></div>
      <div className="full"><button type="submit" className="primary" disabled={busy || !url.trim()}>{t('moduleConfig.rss.add')}</button></div>
    </form>

    {recs.length > 0 && <div className="log-line" style={{ marginTop: 16 }}>
      <p className="help" style={{ marginBottom: 10 }}>{t('moduleConfig.rss.recommended')}</p>
      <div className="ai-preset-chips" style={{ marginBottom: 0 }}>
        {recs.map(rec => <button key={rec.url} type="button" disabled={busy} onClick={() => quickAdd(rec.url)}>+ {rec.title}</button>)}
      </div>
    </div>}

    {editing && <ModalDialog
      title={t('moduleConfig.rss.editFilters', { title: editing.title || editing.url })}
      busy={busy}
      onClose={() => setEditing(undefined)}
      onSubmit={saveFilters}
      footer={<>
        <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={busy}>{t('common:actions.save')}</button>
      </>}
    >
      <div className="ai-form-grid">
        <div className="full"><label htmlFor="rss-edit-inc">{t('moduleConfig.rss.include')}</label><input id="rss-edit-inc" autoFocus value={editInclude} disabled={busy} onChange={event => setEditInclude(event.target.value)} /></div>
        <div className="full"><label htmlFor="rss-edit-exc">{t('moduleConfig.rss.exclude')}</label><input id="rss-edit-exc" value={editExclude} disabled={busy} onChange={event => setEditExclude(event.target.value)} /></div>
      </div>
    </ModalDialog>}

    {data.items.length ? <div className="table-scroll"><table>
      <thead><tr><th>{t('moduleConfig.rss.feed')}</th><th>{t('moduleConfig.rss.filters')}</th><th>{t('groups.actions')}</th></tr></thead>
      <tbody>{data.items.map(item => <tr key={item.id}>
        <th scope="row"><span>{item.title || item.id}</span><p className="help mono">{item.url}</p></th>
        <td data-label={t('moduleConfig.rss.filters')}><span className="help">
          {[item.filters?.include.length ? `+ ${item.filters.include.join(', ')}` : '', item.filters?.exclude.length ? `- ${item.filters.exclude.join(', ')}` : ''].filter(Boolean).join(' / ') || '—'}
        </span></td>
        <td data-label={t('groups.actions')}><div className="ai-pill-row">
          <button type="button" disabled={busy} onClick={() => toggleField(item, { paused: !item.paused })}>{t(item.paused ? 'moduleConfig.rss.resume' : 'moduleConfig.rss.pause')}</button>
          <button type="button" disabled={busy} onClick={() => toggleField(item, { silent: !item.silent })}>{t(item.silent ? 'moduleConfig.rss.unmute' : 'moduleConfig.rss.silent')}</button>
          <button type="button" disabled={busy} onClick={() => { setEditing(item); setEditInclude((item.filters?.include ?? []).join(', ')); setEditExclude((item.filters?.exclude ?? []).join(', ')); }}>{t('moduleConfig.rss.filters')}</button>
          <button type="button" className="danger-text" disabled={busy} onClick={() => setDeletingFeed(item)}>{t('common:actions.delete')}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div> : <p className="help">{t('moduleConfig.rss.empty')}</p>}
    {Math.ceil(data.total / data.pageSize) > 1 && <div className="pagination">
      <button type="button" disabled={data.page === 0 || busy} onClick={() => setPage(Math.max(0, data.page - 1))}>{t('common:actions.previous')}</button>
      <span>{t('groups.page', { page: data.page + 1, pages: Math.max(1, Math.ceil(data.total / data.pageSize)) })}</span>
      <button type="button" disabled={(data.page + 1) * data.pageSize >= data.total || busy} onClick={() => setPage(data.page + 1)}>{t('common:actions.next')}</button>
    </div>}
    {deletingFeed && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('common:actions.delete')}
      danger
      busy={busy}
      onCancel={() => setDeletingFeed(undefined)}
      onConfirm={() => { const target = deletingFeed; setDeletingFeed(undefined); removeFeed(target); }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: deletingFeed.title || deletingFeed.url })}</p>
    </ConfirmDialog>}
  </section>;
}

function RateConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<RateProviderConfig>();
  const [keyInput, setKeyInput] = useState('');
  const [coinGeckoInput, setCoinGeckoInput] = useState('');
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const load = useCallback(async () => {
    setError(undefined);
    try { setConfig(await query<RateProviderConfig>('/api/rate/provider')); }
    catch (failure) { setError(errorCode(failure)); }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const dirty = Boolean(keyInput.trim() || coinGeckoInput.trim());
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!config || busy || !dirty) return;
    void run(async () => {
      const payload: { revision: number; exchangeRateKey?: string; coinGeckoKey?: string } = { revision: config.revision };
      if (keyInput.trim()) payload.exchangeRateKey = keyInput.trim();
      if (coinGeckoInput.trim()) payload.coinGeckoKey = coinGeckoInput.trim();
      setConfig(await query<RateProviderConfig>('/api/rate/provider', 'PUT', payload));
      setKeyInput(''); setCoinGeckoInput('');
    });
  };

  const clearSaved = (target: 'exchangeRate' | 'coinGecko') => {
    if (!config || busy) return;
    if (target === 'exchangeRate' ? config.exchangeRateSource !== 'saved' : config.coinGeckoSource !== 'saved') return;
    void run(async () => {
      const payload = target === 'exchangeRate' ? { revision: config.revision, exchangeRateKey: null } : { revision: config.revision, coinGeckoKey: null };
      setConfig(await query<RateProviderConfig>('/api/rate/provider', 'PUT', payload));
      if (target === 'exchangeRate') setKeyInput(''); else setCoinGeckoInput('');
    });
  };

  if (!config) return <LoadingGate error={error} onRetry={() => void load()} />;
  return <section className="ai-panel">
    <PanelHeader title={t('rate.name')} description={t('moduleConfig.rate.help')} error={error} saved={saved} />
    <form noValidate onSubmit={save}>
      <div className="ai-form-grid">
        <ProviderKeyField id="rate-api-key" label={t('moduleConfig.rate.apiKey')} source={config.exchangeRateSource} value={keyInput} busy={busy} full
          placeholder={config.exchangeRateConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'ExchangeRate-API Key'}
          help={t('moduleConfig.rate.apiKeyHelp')} onChange={v => { setKeyInput(v); setSaved(false); }} onClear={() => clearSaved('exchangeRate')} />
        <ProviderKeyField id="rate-coingecko-key" label={t('moduleConfig.rate.coinGeckoKey')} source={config.coinGeckoSource} value={coinGeckoInput} busy={busy} full
          placeholder={config.coinGeckoConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'CoinGecko Demo API Key'}
          help={t('moduleConfig.rate.coinGeckoKeyHelp')} onChange={v => { setCoinGeckoInput(v); setSaved(false); }} onClear={() => clearSaved('coinGecko')} />
      </div>
      <SaveFooter dirty={dirty} busy={busy} />
    </form>
  </section>;
}

function WeatherConfig({ onDirty, isAdmin = true }: { onDirty(dirty: boolean): void; isAdmin?: boolean }) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState<{ revision: number; location: WeatherLocation | null }>();
  const [provider, setProvider] = useState<WeatherProviderConfig>();
  const [searchText, setSearchText] = useState('');
  const [results, setResults] = useState<WeatherLocation[]>([]);
  const [qweatherHost, setQweatherHost] = useState('');
  const [qweatherKey, setQweatherKey] = useState('');
  const [openWeatherKey, setOpenWeatherKey] = useState('');
  const [confirmClearCity, setConfirmClearCity] = useState(false);
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const load = useCallback(async () => {
    setError(undefined);
    try {
      if (isAdmin) {
        const [def, prov] = await Promise.all([
          query<{ revision: number; location: WeatherLocation | null }>('/api/weather/default'),
          query<WeatherProviderConfig>('/api/weather/provider'),
        ]);
        setCurrent(def); setProvider(prov); setQweatherHost(prov.qweatherHost);
      } else {
        setCurrent(await query<{ revision: number; location: WeatherLocation | null }>('/api/weather/default'));
      }
    } catch (failure) { setError(errorCode(failure)); }
  }, [isAdmin, setError]);
  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const providerDirty = Boolean(provider && (qweatherKey.trim() !== '' || openWeatherKey.trim() !== '' || qweatherHost.trim() !== provider.qweatherHost));
  useEffect(() => { onDirty(providerDirty || Boolean(searchText.trim())); }, [providerDirty, searchText, onDirty]);

  const search = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !searchText.trim()) return;
    void run(async () => {
      const res = await query<{ locations: WeatherLocation[] }>('/api/weather/search', 'POST', { query: searchText.trim() });
      setResults(res.locations);
    }, { markSaved: false });
  };

  const applyDefault = (location: WeatherLocation | null) => {
    if (!current || busy) return;
    void run(async () => {
      setCurrent(await query<{ revision: number; location: WeatherLocation | null }>('/api/weather/default', 'PUT', { revision: current.revision, location }));
      setResults([]); setSearchText('');
    });
  };

  const applyProvider = (next: WeatherProviderConfig) => { setProvider(next); setQweatherHost(next.qweatherHost); };

  const saveProvider = (event: React.FormEvent) => {
    event.preventDefault();
    if (!provider || busy || !providerDirty) return;
    void run(async () => {
      const body: Record<string, unknown> = { revision: provider.revision };
      if (qweatherKey.trim()) body.qweatherKey = qweatherKey.trim();
      if (openWeatherKey.trim()) body.openWeatherKey = openWeatherKey.trim();
      if (qweatherHost.trim() !== provider.qweatherHost) body.qweatherHost = qweatherHost.trim() || null;
      applyProvider(await query<WeatherProviderConfig>('/api/weather/provider', 'PUT', body));
      setQweatherKey(''); setOpenWeatherKey('');
    });
  };

  const clearProviderField = (field: 'openWeatherKey' | 'qweatherKey' | 'qweatherHost') => {
    if (!provider || busy) return;
    void run(async () => {
      applyProvider(await query<WeatherProviderConfig>('/api/weather/provider', 'PUT', { revision: provider.revision, [field]: null }));
      if (field === 'qweatherKey') setQweatherKey('');
      if (field === 'openWeatherKey') setOpenWeatherKey('');
    });
  };

  if (!current || (isAdmin && !provider)) return <LoadingGate error={error} onRetry={() => void load()} />;
  return <section className="ai-panel">
    <PanelHeader title={t('weather.name')} description={t('moduleConfig.weather.help')} error={error} saved={saved} />
    <p><strong>{t('moduleConfig.weather.current')}:</strong> {current.location ? current.location.label : t('moduleConfig.weather.none')}</p>
    {current.location && <p><button type="button" className="danger-text" disabled={busy} onClick={() => setConfirmClearCity(true)}>{t('moduleConfig.weather.clear')}</button></p>}
    <form className="ai-form-grid" onSubmit={search}>
      <div><label htmlFor="weather-search-input">{t('moduleConfig.weather.searchLabel')}</label><input id="weather-search-input" value={searchText} disabled={busy} placeholder="Tokyo / 北京" onChange={event => { setSearchText(event.target.value); setSaved(false); }} /></div>
      <div style={{ alignSelf: 'end' }}><button type="submit" className="primary" disabled={busy || !searchText.trim()}>{t('moduleConfig.weather.searchButton')}</button></div>
    </form>
    {results.length > 0 && <div className="table-scroll"><table><tbody>{results.map(loc => <tr key={loc.id}>
      <th scope="row">{loc.label}</th>
      <td><button type="button" disabled={busy} onClick={() => applyDefault(loc)}>{t('moduleConfig.weather.setDefault')}</button></td>
    </tr>)}</tbody></table></div>}

    {isAdmin && provider && <>
      <hr style={{ margin: '24px 0', border: 0, borderTop: '1px solid var(--line)' }} />
      <h3>{t('moduleConfig.weather.providersTitle')}</h3>
      <p className="help">{t('moduleConfig.weather.providersHelp')}</p>
      <form noValidate onSubmit={saveProvider}>
        <div className="ai-form-grid">
          <ProviderKeyField id="weather-qw-host" label={t('moduleConfig.weather.qweatherHost')} source={provider.qweatherHostSource} value={qweatherHost} busy={busy} password={false}
            placeholder="abc.re.qweatherapi.com" onChange={v => { setQweatherHost(v); setSaved(false); }} onClear={() => clearProviderField('qweatherHost')} />
          <ProviderKeyField id="weather-qw-key" label={t('moduleConfig.weather.qweatherKey')} source={provider.qweatherKeySource} value={qweatherKey} busy={busy}
            placeholder={provider.qweatherKeyConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'QWeather API Key'}
            onChange={v => { setQweatherKey(v); setSaved(false); }} onClear={() => clearProviderField('qweatherKey')} />
          <ProviderKeyField id="weather-ow-key" label={t('moduleConfig.weather.openWeatherKey')} source={provider.openWeatherSource} value={openWeatherKey} busy={busy} full
            placeholder={provider.openWeatherConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'OpenWeatherMap API Key'}
            onChange={v => { setOpenWeatherKey(v); setSaved(false); }} onClear={() => clearProviderField('openWeatherKey')} />
        </div>
        <SaveFooter dirty={providerDirty} busy={busy} />
      </form>
    </>}
    {confirmClearCity && current.location && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('moduleConfig.weather.clear')}
      danger
      busy={busy}
      onCancel={() => setConfirmClearCity(false)}
      onConfirm={() => { setConfirmClearCity(false); applyDefault(null); }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: current.location.label })}</p>
    </ConfirmDialog>}
  </section>;
}

function SubconvConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<SubconvSnapshot>();
  const [draft, setDraft] = useState<SubconvSettings>();
  const [confirmReset, setConfirmReset] = useState(false);
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const apply = (value: SubconvSnapshot) => { setSnapshot(value); setDraft(structuredClone(value.settings)); };
  const load = useCallback(async () => {
    setError(undefined);
    try { apply(await query<SubconvSnapshot>('/api/subconv/settings')); }
    catch (failure) { setError(errorCode(failure)); }
  }, [setError]);
  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const dirty = Boolean(snapshot && draft && JSON.stringify(snapshot.settings) !== JSON.stringify(draft));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!snapshot || !draft || busy) return;
    void run(async () => apply(await query<SubconvSnapshot>('/api/subconv/settings', 'PUT', { revision: snapshot.revision, settings: draft })));
  };

  const reset = () => {
    if (!snapshot || busy) return;
    void run(async () => apply(await query<SubconvSnapshot>('/api/subconv/settings/reset', 'POST', { revision: snapshot.revision })));
  };

  if (!snapshot || !draft) return <LoadingGate error={error} onRetry={() => void load()} />;
  const updateOptions = <K extends keyof SubconvSettings['options']>(key: K, value: SubconvSettings['options'][K]) => {
    setDraft(current => current ? { ...current, options: { ...current.options, [key]: value } } : current);
    setSaved(false);
  };

  return <form className="ai-panel" noValidate onSubmit={save}>
    <PanelHeader title={t('subconv.name')} description={t('subconv.description')} error={error} saved={saved} />
    <div className="ai-form-grid">
      <div className="full"><label htmlFor="subconv-backend">{t('moduleConfig.subconv.backend')}</label><input id="subconv-backend" type="url" value={draft.backend} disabled={busy} placeholder="https://sub.example.com/sub" onChange={event => { setDraft({ ...draft, backend: event.target.value }); setSaved(false); }} /></div>
      <div>
        <label htmlFor="subconv-target">{t('moduleConfig.subconv.target')}</label>
        <MiuixSelect id="subconv-target" value={draft.options.target} disabled={busy}
          options={subconvTargets.map(item => ({ value: item.id, label: item.label }))}
          onChange={value => updateOptions('target', value as SubconvSettings['options']['target'])} />
      </div>
      <div>
        <label htmlFor="subconv-preset">{t('moduleConfig.subconv.preset')}</label>
        <MiuixSelect id="subconv-preset" value={subconvPresets.find(item => item.url === draft.options.remoteConfig)?.id ?? ''} disabled={busy}
          options={[
            { value: '', label: t('moduleConfig.subconv.customPreset') },
            ...subconvPresets.map(item => ({ value: item.id, label: item.label })),
          ]}
          onChange={value => { const found = subconvPresets.find(item => item.id === value); if (found) updateOptions('remoteConfig', found.url); }} />
      </div>
      <div className="full"><label htmlFor="subconv-remote">{t('moduleConfig.subconv.remoteConfig')}</label><input id="subconv-remote" type="url" value={draft.options.remoteConfig} disabled={busy} onChange={event => updateOptions('remoteConfig', event.target.value)} /></div>
      <div><label htmlFor="subconv-include">{t('moduleConfig.subconv.include')}</label><input id="subconv-include" value={draft.options.include} disabled={busy} onChange={event => updateOptions('include', event.target.value)} /></div>
      <div><label htmlFor="subconv-exclude">{t('moduleConfig.subconv.exclude')}</label><input id="subconv-exclude" value={draft.options.exclude} disabled={busy} onChange={event => updateOptions('exclude', event.target.value)} /></div>
      <div><label htmlFor="subconv-filename">{t('moduleConfig.subconv.filename')}</label><input id="subconv-filename" value={draft.options.filename} disabled={busy} onChange={event => updateOptions('filename', event.target.value)} /></div>
      {subconvTriStateFields.map(field => <div key={field}>
        <label htmlFor={`subconv-${field}`}>{field.toUpperCase()}</label>
        <MiuixSelect id={`subconv-${field}`} value={draft.options[field] === null ? 'default' : draft.options[field] ? 'true' : 'false'} disabled={busy}
          options={[
            { value: 'default', label: t('moduleConfig.subconv.triDefault') },
            { value: 'true', label: t('common:yes') },
            { value: 'false', label: t('common:no') },
          ]}
          onChange={value => updateOptions(field, value === 'default' ? null : value === 'true')} />
      </div>)}
    </div>
    <div className="ai-check-row" style={{ marginTop: 12 }}>
      {subconvBooleanFields.map(field => <label key={field}><input type="checkbox" checked={draft.options[field]} disabled={busy} onChange={event => updateOptions(field, event.target.checked)} />{t(`moduleConfig.subconv.flags.${field}`)}</label>)}
    </div>
    <SaveFooter dirty={dirty} busy={busy} left={<button type="button" className="danger-text" disabled={busy} onClick={() => setConfirmReset(true)}>{t('moduleConfig.subconv.reset')}</button>} />
    {confirmReset && <ConfirmDialog
      title={t('moduleConfig.subconv.reset')}
      confirm={t('moduleConfig.subconv.reset')}
      danger
      busy={busy}
      onCancel={() => setConfirmReset(false)}
      onConfirm={() => { setConfirmReset(false); reset(); }}
    >
      <p>{t('moduleConfig.subconv.resetConfirmHelp')}</p>
    </ConfirmDialog>}
  </form>;
}

function RelayConfig({ onDirty, timeZone }: { onDirty(dirty: boolean): void; timeZone: string }) {
  const { t, i18n } = useTranslation();
  const subpageHost = useSubpageHost();
  const [data, setData] = useState<RelaySettings>();
  const [enabled, setEnabled] = useState(false);
  const [contacts, setContacts] = useState<RelayContactList>();
  const [blocked, setBlocked] = useState<RelayOwnerContact[]>([]);
  const [blockUserInput, setBlockUserInput] = useState('');
  const [blockFormError, setBlockFormError] = useState<string>();
  const [confirmAction, setConfirmAction] = useState<{ kind: 'block' | 'unblock'; item: RelayOwnerContact }>();
  const [contactPage, setContactPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const [history, setHistory] = useState<RelayHistory>();
  const [historyPage, setHistoryPage] = useState(0);
  const [historyError, setHistoryError] = useState<string>();
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const loadContacts = useCallback(async (page: number) => {
    try { setContacts(await query<RelayContactList>(`/api/relay/contacts?page=${page}`)); }
    catch { setContacts(undefined); }
  }, []);

  const loadBlocked = useCallback(async () => {
    try {
      const res = await query<RelayBlockedList>('/api/relay/blocked');
      setBlocked(res.items);
    } catch { setBlocked([]); }
  }, []);

  const loadHistory = useCallback(async (id: string, page: number) => {
    setHistoryError(undefined);
    try { setHistory(await query<RelayHistory>(`/api/relay/contacts/${encodeURIComponent(id)}/history?page=${page}`)); }
    catch (failure) { setHistoryError(errorCode(failure)); }
  }, []);

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const value = await query<RelaySettings>('/api/relay/settings');
      setData(value); setEnabled(value.enabled);
    } catch (failure) { setError(errorCode(failure)); }
  }, [setError]);
  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);
  useEffect(() => { void loadBlocked(); }, [loadBlocked]);
  useEffect(() => { if (data?.ownerBound) void loadContacts(contactPage); }, [data?.ownerBound, contactPage, loadContacts]);
  useEffect(() => { if (selectedId) void loadHistory(selectedId, historyPage); }, [selectedId, historyPage, loadHistory]);
  const dirty = Boolean(data && enabled !== data.enabled);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!data || busy) return;
    void run(async () => {
      const next = await query<RelaySettings>('/api/relay/settings', 'PUT', { enabled, revision: data.revision });
      setData(next); setEnabled(next.enabled);
      await loadBlocked();
      if (next.ownerBound) await loadContacts(contactPage);
    });
  };

  const addBlockedUser = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBlockFormError(undefined);
    const parsedId = Number(blockUserInput.trim());
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      setBlockFormError(t('moduleConfig.relay.invalidUserId'));
      return;
    }
    void run(async () => {
      await query('/api/relay/blocked', 'POST', { userId: parsedId });
      setBlockUserInput('');
      await Promise.all([load(), loadBlocked(), loadContacts(contactPage)]);
    });
  };

  const runBlockMutation = (kind: 'block' | 'unblock', item: RelayOwnerContact) => {
    if (busy) return;
    void run(async () => {
      await query(`/api/relay/contacts/${kind}`, 'POST', { id: item.id, revision: item.revision });
      await Promise.all([loadBlocked(), loadContacts(contactPage)]);
    });
  };

  if (!data) return <LoadingGate error={error} onRetry={() => void load()} />;
  return <SubpageHostProvider value={subpageHost.controller}>
    <SubpageStack
      open={Boolean(selectedId)}
      overlay={selectedId ? <section className="ai-panel" aria-label={t('moduleConfig.relay.historyTitle')}>
        <SubpageHeader
          title={history ? `${t('moduleConfig.relay.historyTitle')} · ${history.contact.visitor.name}` : t('moduleConfig.relay.historyTitle')}
          onBack={() => { setSelectedId(undefined); setHistory(undefined); setHistoryError(undefined); }}
        />
        {historyError && <TransientStatus variant="error">{t(`common:errors.${historyError}`)}</TransientStatus>}
        {history ? (history.items.length ? <>
          <div className="table-scroll"><table>
            <thead><tr><th>{t('moduleConfig.relay.sender')}</th><th>{t('moduleConfig.relay.message')}</th><th>{t('moduleConfig.relay.time')}</th></tr></thead>
            <tbody>{history.items.map((entry, idx) => <tr key={`${entry.at}-${idx}`}>
              <th scope="row">{t(entry.sender === 'owner' ? 'moduleConfig.relay.senderOwner' : 'moduleConfig.relay.senderVisitor')}</th>
              <td>{entry.text}</td>
              <td><time dateTime={new Date(entry.at).toISOString()}>{formatDateTime(entry.at, i18n.language, timeZone, { dateStyle: 'short', timeStyle: 'short' })}</time></td>
            </tr>)}</tbody>
          </table></div>
          <div className="pagination">
            <button type="button" disabled={history.page === 0} onClick={() => setHistoryPage(value => Math.max(0, value - 1))}>{t('common:actions.previous')}</button>
            <span>{t('groups.page', { page: history.page + 1, pages: history.totalPages })}</span>
            <button type="button" disabled={history.page + 1 >= history.totalPages} onClick={() => setHistoryPage(value => value + 1)}>{t('common:actions.next')}</button>
          </div>
        </> : <p className="help">{t('moduleConfig.relay.noHistory')}</p>) : !historyError && <p className="loading" role="status">{t('state.loading')}</p>}
      </section> : null}
    >
      <div className="ai-panel">
        <form onSubmit={save}>
          <PanelHeader title={t('modules.relayName')} description={t('modules.relayDescription')} error={selectedId ? undefined : error} saved={selectedId ? false : saved} />
        <div className="ai-check-row" style={{ marginBottom: 12 }}>
          <label><input type="checkbox" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setSaved(false); }} />{t('moduleConfig.relay.enabled')}</label>
        </div>
        <p className="help">{t(data.ownerBound ? 'moduleConfig.relay.ownerBound' : 'moduleConfig.relay.ownerUnbound')}</p>
        <SaveFooter dirty={dirty} busy={busy} />
      </form>
      {data.ownerBound && <section className="log-line">
        <h2>{t('moduleConfig.relay.contactsTitle')}</h2>
        {contacts?.items.length ? <>
          <div className="table-scroll"><table>
            <thead><tr><th>{t('moduleConfig.relay.visitor')}</th><th>{t('status.state')}</th><th>{t('groups.actions')}</th></tr></thead>
            <tbody>{contacts.items.map(item => <tr key={item.id}>
              <th scope="row"><span>{item.visitor.name}</span>{item.visitor.username && <span className="help"> @{item.visitor.username}</span>} <code>{item.visitor.id}</code></th>
              <td>{t(`moduleConfig.relay.states.${item.status}`)}</td>
              <td>
                <div className="ai-pill-row">
                  <button type="button" onClick={() => { subpageHost.captureScroll(); setHistory(undefined); setSelectedId(item.id); setHistoryPage(0); }}>{t('moduleConfig.relay.viewHistory')}</button>
                  {item.status === 'blocked' ? (
                    <button type="button" disabled={busy} onClick={() => setConfirmAction({ kind: 'unblock', item })}>{t('moduleConfig.relay.unblock')}</button>
                  ) : (
                    <button type="button" className="danger-text" disabled={busy} onClick={() => setConfirmAction({ kind: 'block', item })}>{t('moduleConfig.relay.block')}</button>
                  )}
                </div>
              </td>
            </tr>)}</tbody>
          </table></div>
          {contacts.totalPages > 1 && <div className="pagination">
            <button type="button" disabled={contactPage === 0} onClick={() => setContactPage(value => Math.max(0, value - 1))}>{t('common:actions.previous')}</button>
            <span>{t('groups.page', { page: contacts.page + 1, pages: contacts.totalPages })}</span>
            <button type="button" disabled={contacts.page + 1 >= contacts.totalPages} onClick={() => setContactPage(value => value + 1)}>{t('common:actions.next')}</button>
          </div>}
        </> : <p className="help">{t('moduleConfig.relay.noContacts')}</p>}
      </section>}
      <section className="log-line" style={{ marginTop: 16 }}>
        <h2>{t('moduleConfig.relay.blockedTitle')}</h2>
        <p className="help" style={{ marginBottom: 10 }}>{t('moduleConfig.relay.blockedHelp')}</p>
        {blockFormError && <TransientStatus variant="error" onDismiss={() => setBlockFormError(undefined)}>{blockFormError}</TransientStatus>}
        <form className="authorize-form" style={{ border: 0, padding: '8px 0', boxShadow: 'none', background: 'transparent', marginBottom: 10 }} noValidate onSubmit={addBlockedUser}>
          <div>
            <label htmlFor="relay-block-user">{t('moduleConfig.relay.blockUserId')}</label>
            <input id="relay-block-user" inputMode="numeric" value={blockUserInput} disabled={busy} placeholder="123456789" onChange={event => setBlockUserInput(event.target.value)} />
          </div>
          <button type="submit" disabled={busy || !blockUserInput.trim()}>{t('moduleConfig.relay.blockUserAdd')}</button>
        </form>
        {blocked.length ? <div className="ai-preset-chips">
          {blocked.map(item => (
            <button key={item.id} type="button" disabled={busy} onClick={() => setConfirmAction({ kind: 'unblock', item })}>
              × {item.visitor.name !== String(item.visitor.id) ? `${item.visitor.name} (${item.visitor.id})` : item.visitor.id}
            </button>
          ))}
        </div> : <p className="help">{t('moduleConfig.relay.noBlocked')}</p>}
      </section>
      {confirmAction && <ConfirmDialog
        title={t(confirmAction.kind === 'block' ? 'moduleConfig.relay.block' : 'moduleConfig.relay.unblock')}
        confirm={t(confirmAction.kind === 'block' ? 'moduleConfig.relay.block' : 'moduleConfig.relay.unblock')}
        danger={confirmAction.kind === 'block'}
        busy={busy}
        onCancel={() => setConfirmAction(undefined)}
        onConfirm={() => {
          const target = confirmAction;
          setConfirmAction(undefined);
          runBlockMutation(target.kind, target.item);
        }}
      >
        <p>{t(confirmAction.kind === 'block' ? 'moduleConfig.relay.blockConfirm' : 'moduleConfig.relay.unblockConfirm', {
          name: confirmAction.item.visitor.name !== String(confirmAction.item.visitor.id)
            ? `${confirmAction.item.visitor.name} (${confirmAction.item.visitor.id})`
            : String(confirmAction.item.visitor.id),
        })}</p>
      </ConfirmDialog>}
      </div>
    </SubpageStack>
  </SubpageHostProvider>;
}

function ModerationConfig({ onDirty, isAdmin = true }: { onDirty(dirty: boolean): void; isAdmin?: boolean }) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<{ id: number; title: string }[]>();
  const [chatId, setChatId] = useState<number>();
  const [snapshot, setSnapshot] = useState<ModerationSnapshot>();
  const [draft, setDraft] = useState<ModerationSettings>();
  const [keywordsText, setKeywordsText] = useState('');
  const [blockedText, setBlockedText] = useState('');
  const [allowedText, setAllowedText] = useState('');
  const [exemptText, setExemptText] = useState('');
  const [loadingGroup, setLoadingGroup] = useState(false);
  const [pendingGroup, setPendingGroup] = useState<number>();
  const groupRequest = useRef(0);
  const { busy, error, errorFields, saved, setError, setSaved, run } = useActionState();

  const loadGroups = useCallback(async () => {
    setError(undefined);
    try {
      const items = isAdmin
        ? await authorizedGroups()
        : (await query<{ items: { id: number; title: string }[] }>('/api/me/moderation/groups')).items;
      setGroups(items);
      setChatId(current => current ?? items[0]?.id);
    } catch (failure) { setError(errorCode(failure)); }
  }, [isAdmin, setError]);
  useEffect(() => { void loadGroups(); onDirty(false); }, [loadGroups, onDirty]);

  const syncSnapshot = useCallback((value: ModerationSnapshot) => {
    setSnapshot(value); setDraft(structuredClone(value.settings));
    setKeywordsText(value.settings.rules.keywordGroups.map(group => group.join(', ')).join('\n'));
    setBlockedText(value.settings.rules.blockedDomains.join(', '));
    setAllowedText(value.settings.rules.allowedDomains.join(', '));
    setExemptText(value.settings.rules.exemptUserIds.join(', '));
  }, []);

  const loadGroup = useCallback(async (targetId: number) => {
    const request = ++groupRequest.current;
    setError(undefined); setSaved(false); setLoadingGroup(true);
    try {
      const value = await query<ModerationSnapshot>(`/api/moderation/${targetId}/settings`);
      if (value.chatId !== targetId) throw new ApiError('INVALID_OUTPUT');
      if (request !== groupRequest.current) return;
      syncSnapshot(value);
    } catch (failure) { if (request === groupRequest.current) setError(errorCode(failure)); }
    finally { if (request === groupRequest.current) setLoadingGroup(false); }
  }, [setError, setSaved, syncSnapshot]);
  useEffect(() => {
    if (chatId === undefined) return;
    void loadGroup(chatId);
    return () => { groupRequest.current++; };
  }, [chatId, loadGroup]);

  const candidate: ModerationSettings | undefined = draft ? {
    ...draft,
    rules: {
      ...draft.rules,
      keywordGroups: keywordsText.split('\n').map(line => line.split(/[,，]+/).map(item => item.trim()).filter(Boolean)).filter(group => group.length > 0),
      blockedDomains: blockedText.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean),
      allowedDomains: allowedText.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean),
      exemptUserIds: [...new Set(exemptText.split(/[\s,，]+/).map(item => Number(item.trim())).filter(n => Number.isSafeInteger(n) && n > 0))],
    },
  } : undefined;
  const dirty = Boolean(snapshot && candidate && JSON.stringify(snapshot.settings) !== JSON.stringify(candidate));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!snapshot || !candidate || snapshot.chatId !== chatId || chatId === undefined || busy || loadingGroup) return;
    void run(async () => {
      const next = await query<ModerationSnapshot>(`/api/moderation/${chatId}/settings`, 'PUT', { revision: snapshot.revision, settings: candidate });
      syncSnapshot(next);
    });
  };

  const resumeGroup = () => {
    if (!snapshot || snapshot.chatId !== chatId || chatId === undefined || busy || loadingGroup) return;
    void run(async () => {
      const next = await query<ModerationSnapshot>(`/api/moderation/${chatId}/resume`, 'POST', { revision: snapshot.revision });
      syncSnapshot(next);
    });
  };

  function switchGroup(id: number) {
    groupRequest.current++;
    setPendingGroup(undefined);
    setSnapshot(undefined); setDraft(undefined); setError(undefined); setChatId(id);
  }

  if (!groups) return <LoadingGate error={error} onRetry={() => void loadGroups()} />;
  if (!groups.length) return <section className="ai-panel"><h2>{t('modules.moderationName')}</h2><p className="help">{t('moduleConfig.moderation.noGroups')}</p></section>;

  return <section className="ai-panel">
    <PanelHeader title={t('modules.moderationName')} description={t('modules.moderationDescription')} error={error} errorFields={errorFields} saved={saved} />
    <div style={{ marginBottom: 16 }}>
      <label htmlFor="mod-group-select">{t('moduleConfig.moderation.group')}</label>
      <MiuixSelect id="mod-group-select" value={chatId !== undefined ? String(chatId) : ''} disabled={busy}
        options={groups.map(group => ({ value: String(group.id), label: `${group.title || group.id} (${group.id})` }))}
        onChange={value => {
          const id = Number(value);
          if (dirty) setPendingGroup(id); else switchGroup(id);
        }} />
    </div>
    {pendingGroup !== undefined && <ConfirmDialog title={t('state.leaveTitle')} danger confirm={t('state.discard')}
      onCancel={() => setPendingGroup(undefined)} onConfirm={() => switchGroup(pendingGroup)}><p>{t('state.leaveHelp')}</p></ConfirmDialog>}
    {loadingGroup ? <p className="loading" role="status">{t('state.loading')}</p> : snapshot && draft && <form noValidate onSubmit={save}>
      {snapshot.paused && <p className="notice error">{t('moduleConfig.moderation.paused')} <button type="button" disabled={busy} onClick={resumeGroup}>{t('moduleConfig.moderation.resume')}</button></p>}
      <div className="ai-form-grid">
        <div className="ai-check-row full">
          <label><input type="checkbox" checked={draft.listening} disabled={busy} onChange={event => {
            const on = event.target.checked;
            setDraft({
              ...draft,
              listening: on,
              rules: !on ? { ...draft.rules, enabled: false } : draft.rules,
              digest: !on ? { ...draft.digest, enabled: false } : draft.digest,
            });
          }} />{t('moduleConfig.moderation.listening')}</label>
          <label><input type="checkbox" checked={draft.rules.enabled} disabled={busy} onChange={event => {
            const on = event.target.checked;
            setDraft({ ...draft, listening: on ? true : draft.listening, rules: { ...draft.rules, enabled: on } });
          }} />{t('moduleConfig.moderation.rules')}</label>
          <label><input type="checkbox" checked={draft.rules.blockInvites} disabled={busy} onChange={event => {
            const on = event.target.checked;
            setDraft({ ...draft, listening: on ? true : draft.listening, rules: { ...draft.rules, enabled: on ? true : draft.rules.enabled, blockInvites: on } });
          }} />{t('moduleConfig.moderation.blockInvites')}</label>
          <label><input type="checkbox" checked={draft.verification.enabled} disabled={busy} onChange={event => setDraft({ ...draft, verification: { ...draft.verification, enabled: event.target.checked } })} />{t('moduleConfig.moderation.verification')}</label>
          <label><input type="checkbox" checked={draft.reports.enabled} disabled={busy} onChange={event => setDraft({ ...draft, reports: { ...draft.reports, enabled: event.target.checked } })} />{t('moduleConfig.moderation.reports')}</label>
          <label><input type="checkbox" checked={draft.digest.enabled} disabled={busy} onChange={event => {
            const on = event.target.checked;
            setDraft({ ...draft, listening: on ? true : draft.listening, digest: { ...draft.digest, enabled: on } });
          }} />{t('moduleConfig.moderation.digest')}</label>
          <label><input type="checkbox" checked={draft.cleanup.enabled} disabled={busy} onChange={event => setDraft({ ...draft, cleanup: { ...draft.cleanup, enabled: event.target.checked } })} />{t('moduleConfig.moderation.cleanup')}</label>
          <label><input type="checkbox" checked={draft.autoUnpin.enabled} disabled={busy} onChange={event => setDraft({ ...draft, autoUnpin: { ...draft.autoUnpin, enabled: event.target.checked } })} />{t('moduleConfig.moderation.autoUnpin')}</label>
        </div>
        <div>
          <label htmlFor="mod-lang">{t('moduleConfig.moderation.language')}</label>
          <MiuixSelect id="mod-lang" value={draft.language ?? ''} disabled={busy}
            options={[
              { value: '', label: t('common:languages.auto') },
              ...supportedLocales.map(loc => ({ value: loc, label: t(`common:languages.${loc}`) })),
            ]}
            onChange={value => setDraft({ ...draft, language: (value || null) as Locale | null })} />
        </div>
        <div><label htmlFor="mod-verify-timeout">{t('moduleConfig.moderation.verifyTimeout')}</label><NumberInput id="mod-verify-timeout" min={30} max={240} value={draft.verification.timeoutSeconds} disabled={busy} onValueChange={timeoutSeconds => setDraft({ ...draft, verification: { ...draft.verification, timeoutSeconds } })} /></div>
        <div><label htmlFor="mod-digest-time">{t('moduleConfig.moderation.digestTime')}</label><input id="mod-digest-time" value={draft.digest.time} placeholder="23:00" disabled={busy} onChange={event => setDraft({ ...draft, digest: { ...draft.digest, time: event.target.value } })} /></div>
        <div><label htmlFor="mod-digest-tz">{t('moduleConfig.moderation.digestTimeZone')}</label><input id="mod-digest-tz" value={draft.digest.timeZone ?? ''} placeholder={snapshot.botTimeZone} disabled={busy} onChange={event => setDraft({ ...draft, digest: { ...draft.digest, timeZone: event.target.value.trim() || null } })} /></div>
        <div className="full"><label htmlFor="mod-keywords">{t('moduleConfig.moderation.keywords')}</label><textarea id="mod-keywords" rows={3} value={keywordsText} disabled={busy} placeholder="广告, 代购" onChange={event => setKeywordsText(event.target.value)} /></div>
        <div><label htmlFor="mod-blocked">{t('moduleConfig.moderation.blockedDomains')}</label><input id="mod-blocked" value={blockedText} disabled={busy} placeholder="spam.example" onChange={event => setBlockedText(event.target.value)} /></div>
        <div><label htmlFor="mod-allowed">{t('moduleConfig.moderation.allowedDomains')}</label><input id="mod-allowed" value={allowedText} disabled={busy} placeholder="github.com" onChange={event => setAllowedText(event.target.value)} /></div>
        <div className="full"><label htmlFor="mod-exempt">{t('moduleConfig.moderation.exemptUsers')}</label><input id="mod-exempt" value={exemptText} disabled={busy} placeholder="123456, 789012" onChange={event => setExemptText(event.target.value)} /></div>
      </div>
      <SaveFooter dirty={dirty} busy={busy || loadingGroup} />
    </form>}
  </section>;
}

function ShuoConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<ShuoSettingsSnapshot>();
  const [draft, setDraft] = useState<ShuoSettings>();
  const [githubToken, setGithubToken] = useState('');
  const [pending, setPending] = useState<Confirmation>();
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const apply = (value: ShuoSettingsSnapshot) => {
    setSnapshot(value);
    setDraft(structuredClone(value.saved));
    setGithubToken('');
  };
  const load = useCallback(async () => {
    setError(undefined);
    try { apply(await query<ShuoSettingsSnapshot>('/api/modules/shuo/config')); }
    catch (failure) { setError(errorCode(failure)); }
  }, [setError]);
  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const dirty = Boolean(snapshot && draft && (
    JSON.stringify(snapshot.saved) !== JSON.stringify(draft)
    || githubToken.trim() !== ''
  ));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!snapshot || !draft || busy || !dirty) return;
    void run(async () => {
      const result = await action<ShuoSettingsSnapshot>('/api/modules/shuo/config', 'PUT', {
        revision: snapshot.revision,
        settings: draft,
        ...(githubToken.trim() ? { githubToken: githubToken.trim() } : {}),
      });
      if (result.status === 'succeeded') { apply(result.data); setSaved(true); }
      else if (result.status === 'pending_confirmation') setPending(result.confirmation);
    }, { markSaved: false });
  };

  const clearTokenNow = () => {
    if (!snapshot || busy) return;
    void run(async () => {
      const result = await action<ShuoSettingsSnapshot>('/api/modules/shuo/config', 'PUT', {
        revision: snapshot.revision,
        settings: snapshot.saved,
        clearGithubToken: true,
      });
      if (result.status === 'succeeded') apply(result.data);
      else if (result.status === 'pending_confirmation') {
        apply(await query<ShuoSettingsSnapshot>('/api/confirm', 'POST', { token: result.confirmation.token }));
      }
    });
  };

  const confirmSave = () => {
    if (!pending || busy) return;
    void run(async () => {
      apply(await query<ShuoSettingsSnapshot>('/api/confirm', 'POST', { token: pending.token }));
      setPending(undefined);
    }, { onError: () => setPending(undefined) });
  };

  if (!snapshot || !draft) return <LoadingGate error={error} onRetry={() => void load()} />;
  const setField = <K extends keyof ShuoSettings>(key: K, value: ShuoSettings[K]) => { setDraft({ ...draft, [key]: value }); setSaved(false); };
  const tokenSource = snapshot.tokenSource ?? (snapshot.credentialReady ? 'env' : 'none');

  return <form className="ai-panel" noValidate onSubmit={save}>
    <PanelHeader title={t('shuo.name')} description={t('shuo.description')} error={error} saved={saved} />
    <div className="ai-form-grid">
      <div className="ai-check-row full"><label><input type="checkbox" checked={draft.enabled} disabled={busy} onChange={event => setField('enabled', event.target.checked)} />{t('shuo.fields.enabled')}</label></div>
      <div><label htmlFor="shuo-repo">{t('shuo.fields.repository')}</label><input id="shuo-repo" value={draft.repository} disabled={busy} placeholder="owner/repo" onChange={event => setField('repository', event.target.value)} /></div>
      <div><label htmlFor="shuo-branch">{t('shuo.fields.branch')}</label><input id="shuo-branch" value={draft.branch} disabled={busy} placeholder="main" onChange={event => setField('branch', event.target.value)} /></div>
      <div className="full"><label htmlFor="shuo-path">{t('shuo.fields.path')}</label><input id="shuo-path" value={draft.path} disabled={busy} placeholder="shuoshuo.json" onChange={event => setField('path', event.target.value)} /></div>
      <ProviderKeyField
        id="shuo-github-token"
        label={t('shuo.fields.githubToken')}
        source={tokenSource}
        value={githubToken}
        maxLength={255}
        busy={busy}
        full
        autoDisableNote={snapshot.saved.enabled}
        placeholder={tokenSource !== 'none' ? t('moduleConfig.providerKeepPlaceholder') : t('shuo.fields.githubTokenPlaceholder')}
        help={t('shuo.fields.githubTokenHelp')}
        onChange={v => { setGithubToken(v); setSaved(false); }}
        onClear={clearTokenNow}
      />
      <div><label htmlFor="shuo-author">{t('shuo.fields.author')}</label><input id="shuo-author" value={draft.author} disabled={busy} onChange={event => setField('author', event.target.value)} /></div>
      <div><label htmlFor="shuo-avatar">{t('shuo.fields.avatar')}</label><input id="shuo-avatar" type="url" value={draft.avatar} disabled={busy} placeholder="https://example.com/avatar.png" onChange={event => setField('avatar', event.target.value)} /></div>
    </div>
    <SaveFooter dirty={dirty} busy={busy} />
    {pending && <ConfirmDialog title={t('confirmation.settingsTitle')} danger busy={busy} onCancel={() => setPending(undefined)} onConfirm={confirmSave}><p>{t('confirmation.settingsHelp')}</p></ConfirmDialog>}
  </form>;
}

function defaultLocalDateTime(): string {
  const next = new Date(Date.now() + 3600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T${pad(next.getHours())}:${pad(next.getMinutes())}`;
}

function RemindConfig({ onDirty, timeZone: botTimeZone }: { onDirty(dirty: boolean): void; timeZone: string }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState(0);
  const [data, setData] = useState<RemindList>();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<RemindSchedule['kind']>('once');
  const [onceAt, setOnceAt] = useState(defaultLocalDateTime);
  const [time, setTime] = useState('09:00');
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [minutes, setMinutes] = useState('30');
  const [timeZone, setTimeZone] = useState(botTimeZone);
  const [pendingDelete, setPendingDelete] = useState<{ item: RemindView; confirmation: Confirmation }>();
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const load = useCallback(async (targetPage = page) => {
    setError(undefined);
    try { setData(await query<RemindList>(`/api/remind?page=${targetPage}`)); }
    catch (failure) { setError(errorCode(failure)); }
  }, [page, setError]);
  useEffect(() => { void load(page); }, [page, load]);
  useEffect(() => { onDirty(Boolean(text.trim())); }, [text, onDirty]);

  const createRemind = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !text.trim()) return;
    let schedule: RemindSchedule;
    if (kind === 'once') {
      const parsed = onceAt ? new Date(onceAt) : new Date(NaN);
      if (Number.isNaN(parsed.getTime())) { setError('INVALID_INPUT'); return; }
      schedule = { kind: 'once', at: parsed.toISOString() };
    } else if (kind === 'daily') {
      schedule = { kind: 'daily', time, timeZone: timeZone.trim() || botTimeZone };
    } else if (kind === 'weekly') {
      if (!weekdays.length) { setError('INVALID_INPUT'); return; }
      schedule = { kind: 'weekly', weekdays: [...weekdays].sort((a, b) => a - b), time, timeZone: timeZone.trim() || botTimeZone };
    } else {
      const n = Number(minutes);
      if (!Number.isSafeInteger(n) || n < 1 || n > 43_200) { setError('INVALID_INPUT'); return; }
      schedule = { kind: 'interval', minutes: n };
    }
    void run(async () => {
      await query('/api/remind', 'POST', { text: text.trim(), schedule });
      setText(''); onDirty(false);
      await load(0); setPage(0);
    });
  };

  const toggleItem = (item: RemindView) => {
    if (busy) return;
    void run(async () => {
      await query('/api/remind/toggle', 'POST', { id: item.id, revision: item.revision });
      await load(page);
    });
  };

  const requestDelete = (item: RemindView) => {
    if (busy) return;
    void run(async () => {
      const res = await action('/api/remind/remove', 'POST', { id: item.id, revision: item.revision });
      if (res.status === 'pending_confirmation') setPendingDelete({ item, confirmation: res.confirmation });
      else { await load(page); setSaved(true); }
    }, { markSaved: false });
  };

  const confirmDelete = () => {
    if (!pendingDelete || busy) return;
    void run(async () => {
      await query('/api/confirm', 'POST', { token: pendingDelete.confirmation.token });
      setPendingDelete(undefined);
      await load(page);
    }, { onError: () => setPendingDelete(undefined) });
  };

  const scheduleText = (item: RemindView) => {
    const s = item.schedule;
    if (s.kind === 'once') return t('moduleConfig.remind.once');
    if (s.kind === 'daily') return `${t('moduleConfig.remind.daily')} ${s.time} (${s.timeZone})`;
    if (s.kind === 'weekly') return `${t('moduleConfig.remind.weekly')} ${s.weekdays.map(d => t(`moduleConfig.remind.wd${d}`)).join(', ')} ${s.time} (${s.timeZone})`;
    return t('moduleConfig.remind.everyMinutes', { minutes: s.minutes });
  };

  if (!data) return <LoadingGate error={error} onRetry={() => void load(page)} />;
  return <section className="ai-panel">
    <PanelHeader title={t('modules.remindName')} description={t('moduleConfig.remind.help')} error={error} saved={saved} />
    <form className="ai-form-grid" onSubmit={createRemind}>
      <div className="full">
        <label htmlFor="remind-text">{t('moduleConfig.remind.text')}</label>
        <input id="remind-text" value={text} maxLength={500} disabled={busy} placeholder={t('moduleConfig.remind.textPlaceholder')} onChange={event => { setText(event.target.value); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="remind-kind">{t('moduleConfig.remind.kind')}</label>
        <MiuixSelect id="remind-kind" value={kind} disabled={busy} options={[
          { value: 'once', label: t('moduleConfig.remind.once') },
          { value: 'daily', label: t('moduleConfig.remind.daily') },
          { value: 'weekly', label: t('moduleConfig.remind.weekly') },
          { value: 'interval', label: t('moduleConfig.remind.interval') },
        ]} onChange={next => setKind(next as RemindSchedule['kind'])} />
      </div>
      {kind === 'once' && <div>
        <label htmlFor="remind-once-at">{t('moduleConfig.remind.onceAt')}</label>
        <MiuixDateTimePicker id="remind-once-at" mode="datetime" value={onceAt} disabled={busy} onChange={setOnceAt} />
      </div>}
      {(kind === 'daily' || kind === 'weekly') && <>
        <div>
          <label htmlFor="remind-time">{t('moduleConfig.remind.time')}</label>
          <MiuixDateTimePicker id="remind-time" mode="time" value={time} disabled={busy} onChange={setTime} />
        </div>
        <div>
          <label htmlFor="remind-tz">{t('moduleConfig.remind.timeZone')}</label>
          <input id="remind-tz" value={timeZone} disabled={busy} placeholder={botTimeZone} onChange={event => setTimeZone(event.target.value)} />
        </div>
      </>}
      {kind === 'weekly' && <div className="ai-check-row full">
        {[1, 2, 3, 4, 5, 6, 0].map(day => <label key={day}>
          <input type="checkbox" checked={weekdays.includes(day)} disabled={busy} onChange={() => setWeekdays(cur => cur.includes(day) ? cur.filter(d => d !== day) : [...cur, day])} />
          {t(`moduleConfig.remind.wd${day}`)}
        </label>)}
      </div>}
      {kind === 'interval' && <div>
        <label htmlFor="remind-interval">{t('moduleConfig.remind.intervalMinutes')}</label>
        <input id="remind-interval" type="number" min={1} max={43200} value={minutes} disabled={busy} onChange={event => setMinutes(event.target.value)} />
      </div>}
      <div className="full"><button type="submit" className="primary" disabled={busy || !text.trim()}>{t('moduleConfig.remind.create')}</button></div>
    </form>

    {data.items.length ? <div className="table-scroll"><table>
      <thead><tr><th>{t('moduleConfig.remind.text')}</th><th>{t('moduleConfig.remind.schedule')}</th><th>{t('moduleConfig.remind.nextAt')}</th><th>{t('groups.actions')}</th></tr></thead>
      <tbody>{data.items.map(item => <tr key={item.id}>
        <th scope="row">{item.text}</th>
        <td><span className="help">{scheduleText(item)}</span></td>
        <td><span className="help">{item.nextAt ? formatDateTime(item.nextAt, i18n.language,
          item.schedule.kind === 'daily' || item.schedule.kind === 'weekly' ? item.schedule.timeZone : botTimeZone, { showZone: true })
          : t(`moduleConfig.remind.states.${item.state}`)}</span></td>
        <td><div className="ai-pill-row">
          {item.state !== 'completed' && !(item.state === 'unknown' && item.schedule.kind === 'once') && <button type="button" disabled={busy} onClick={() => toggleItem(item)}>{t(item.state === 'active' ? 'moduleConfig.rss.pause' : 'moduleConfig.rss.resume')}</button>}
          <button type="button" className="danger-text" disabled={busy} onClick={() => requestDelete(item)}>{t('common:actions.delete')}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div> : <p className="help">{t('moduleConfig.remind.empty')}</p>}
    {data.totalPages > 1 && <div className="pagination">
      <button type="button" disabled={data.page === 0 || busy} onClick={() => setPage(Math.max(0, data.page - 1))}>{t('common:actions.previous')}</button>
      <span>{t('groups.page', { page: data.page + 1, pages: data.totalPages })}</span>
      <button type="button" disabled={data.page + 1 >= data.totalPages || busy} onClick={() => setPage(data.page + 1)}>{t('common:actions.next')}</button>
    </div>}
    {pendingDelete && <ConfirmDialog title={t('moduleConfig.remind.deleteTitle')} danger busy={busy} onCancel={() => setPendingDelete(undefined)} onConfirm={confirmDelete}><p>{pendingDelete.item.text}</p></ConfirmDialog>}
  </section>;
}

function EmbyConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<EmbyConfigView>();
  const [groups, setGroups] = useState<GroupPage['items']>([]);
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [allowAllGroups, setAllowAllGroups] = useState(false);
  const [allowedGroupIds, setAllowedGroupIds] = useState<number[]>([]);
  const [testResult, setTestResult] = useState<EmbyTestResult>();
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const applyEmby = (cfg: EmbyConfigView) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setBaseUrl(cfg.baseUrl);
    setUsername(cfg.username);
    setPassword('');
    setAllowAllGroups(cfg.allowAllAuthorizedGroups);
    setAllowedGroupIds(cfg.allowedGroupIds);
  };

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const [cfg, groupPage] = await Promise.all([
        query<EmbyConfigView>('/api/emby/config'),
        authorizedGroups().catch(() => undefined),
      ]);
      applyEmby(cfg);
      if (groupPage) setGroups(groupPage);
    } catch (err) { setError(errorCode(err)); }
  }, [setError]);

  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const dirty = Boolean(config && (
    enabled !== config.enabled
    || baseUrl.trim() !== config.baseUrl
    || username.trim() !== config.username
    || password !== ''
    || allowAllGroups !== config.allowAllAuthorizedGroups
    || JSON.stringify([...allowedGroupIds].sort((a, b) => a - b)) !== JSON.stringify([...config.allowedGroupIds].sort((a, b) => a - b))
  ));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  function toggleGroup(id: number) {
    setAllowedGroupIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
    setSaved(false);
  }

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (!config || busy || !dirty) return;
    setTestResult(undefined);
    void run(async () => {
      const updated = await query<EmbyConfigView>('/api/emby/config', 'PUT', {
        revision: config.revision,
        enabled,
        baseUrl: baseUrl.trim(),
        username: username.trim(),
        ...(password ? { password } : {}),
        allowAllAuthorizedGroups: allowAllGroups,
        allowedGroupIds,
      });
      applyEmby(updated);
    });
  }

  function clearPasswordNow() {
    if (!config || busy) return;
    setTestResult(undefined);
    void run(async () => {
      const updated = await query<EmbyConfigView>('/api/emby/config', 'PUT', {
        revision: config.revision,
        enabled: config.enabled,
        baseUrl: config.baseUrl,
        username: config.username,
        clearPassword: true,
        allowAllAuthorizedGroups: config.allowAllAuthorizedGroups,
        allowedGroupIds: config.allowedGroupIds,
      });
      applyEmby(updated);
    });
  }

  function runTest() {
    if (!config || busy) return;
    setTestResult(undefined);
    void run(async () => {
      setTestResult(await query<EmbyTestResult>('/api/emby/test', 'POST', {}));
    }, { markSaved: false });
  }

  if (!config) return <LoadingGate error={error} onRetry={() => void load()} />;
  return <section className="ai-panel">
    <PanelHeader title={t('modules.embyName')} description={t('moduleConfig.emby.help')} error={error} saved={saved} />
    <form noValidate onSubmit={save}>
      <div className="ai-form-grid">
        <div className="full">
          <label className="checkbox"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setSaved(false); }} />{t('moduleConfig.emby.enabled')}</label>
        </div>
        <div className="full">
          <label htmlFor="emby-url">{t('moduleConfig.emby.baseUrl')}</label>
          <input id="emby-url" type="url" value={baseUrl} maxLength={512} disabled={busy} placeholder="https://invite-emby.example.com" onChange={event => { setBaseUrl(event.target.value); setSaved(false); }} />
        </div>
        <div>
          <label htmlFor="emby-user">{t('moduleConfig.emby.username')}</label>
          <input id="emby-user" value={username} maxLength={128} disabled={busy} onChange={event => { setUsername(event.target.value); setSaved(false); }} />
        </div>
        <ProviderKeyField
          id="emby-pass"
          label={t('moduleConfig.emby.password')}
          source={config.passwordSource ?? (config.hasPassword ? 'saved' : 'none')}
          value={password}
          maxLength={256}
          busy={busy}
          autoDisableNote={config.enabled}
          placeholder={config.hasPassword ? t('moduleConfig.providerKeepPlaceholder') : ''}
          onChange={v => { setPassword(v); setSaved(false); }}
          onClear={clearPasswordNow}
        />
        <div className="full">
          <label className="checkbox"><input type="checkbox" checked={allowAllGroups} disabled={busy} onChange={event => { setAllowAllGroups(event.target.checked); setSaved(false); }} />{t('moduleConfig.emby.allowAllGroups')}</label>
        </div>
        {!allowAllGroups && <div className="full">
          <label>{t('moduleConfig.emby.allowedGroups')}</label>
          {groups.length ? <div className="ai-pill-row">
            {groups.map(group => <label key={group.id} className="checkbox">
              <input type="checkbox" checked={allowedGroupIds.includes(group.id)} disabled={busy} onChange={() => toggleGroup(group.id)} />
              {group.title || String(group.id)}
            </label>)}
          </div> : <p className="help">{t('moduleConfig.emby.noGroups')}</p>}
        </div>}
      </div>
      {testResult && <TransientStatus>{t('moduleConfig.emby.testOk', { username: testResult.username ?? config.username })}</TransientStatus>}
      <SaveFooter dirty={dirty} busy={busy} left={
        <button type="button" disabled={busy || !config.hasPassword || !config.baseUrl} onClick={runTest}>{t('moduleConfig.emby.test')}</button>
      } />
    </form>
  </section>;
}

function SauceConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<SauceConfigView>();
  const [enabled, setEnabled] = useState(true);
  const [defaultEngine, setDefaultEngine] = useState<SauceEngineMode>('auto');
  const [allowGroups, setAllowGroups] = useState(true);
  const [saucenaoKey, setSaucenaoKey] = useState('');
  const [tracemoeKey, setTracemoeKey] = useState('');
  const { busy, error, saved, setError, setSaved, run } = useActionState();

  const applySauce = (cfg: SauceConfigView) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setDefaultEngine(cfg.defaultEngine);
    setAllowGroups(cfg.allowGroups);
    setSaucenaoKey('');
    setTracemoeKey('');
  };

  const load = useCallback(async () => {
    setError(undefined);
    try {
      applySauce(await query<SauceConfigView>('/api/sauce/config'));
    } catch (err) { setError(errorCode(err)); }
  }, [setError]);

  useEffect(() => { void load(); onDirty(false); }, [load, onDirty]);

  const dirty = Boolean(config && (
    enabled !== config.enabled
    || defaultEngine !== config.defaultEngine
    || allowGroups !== config.allowGroups
    || saucenaoKey.trim() !== ''
    || tracemoeKey.trim() !== ''
  ));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (!config || busy || !dirty) return;
    void run(async () => {
      const updated = await query<SauceConfigView>('/api/sauce/config', 'PUT', {
        revision: config.revision,
        enabled,
        defaultEngine,
        allowGroups,
        ...(saucenaoKey.trim() ? { saucenaoKey: saucenaoKey.trim() } : {}),
        ...(tracemoeKey.trim() ? { tracemoeKey: tracemoeKey.trim() } : {}),
      });
      applySauce(updated);
    });
  }

  function clearKeyNow(kind: 'saucenao' | 'tracemoe') {
    if (!config || busy) return;
    void run(async () => {
      const updated = await query<SauceConfigView>('/api/sauce/config', 'PUT', {
        revision: config.revision,
        enabled: config.enabled,
        defaultEngine: config.defaultEngine,
        allowGroups: config.allowGroups,
        ...(kind === 'saucenao' ? { clearSaucenaoKey: true } : { clearTracemoeKey: true }),
      });
      applySauce(updated);
    });
  }

  if (!config) return <LoadingGate error={error} onRetry={() => void load()} />;
  return <section className="ai-panel">
    <PanelHeader title={t('modules.sauceName')} description={t('moduleConfig.sauce.help')} error={error} saved={saved} />
    <form noValidate onSubmit={save}>
      <div className="ai-form-grid">
        <div className="full">
          <label className="checkbox"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setSaved(false); }} />{t('moduleConfig.sauce.enabled')}</label>
        </div>
        <div className="full">
          <label className="checkbox"><input type="checkbox" checked={allowGroups} disabled={busy} onChange={event => { setAllowGroups(event.target.checked); setSaved(false); }} />{t('moduleConfig.sauce.allowGroups')}</label>
        </div>
        <div className="full">
          <label htmlFor="sauce-engine">{t('moduleConfig.sauce.defaultEngine')}</label>
          <MiuixSelect id="sauce-engine" value={defaultEngine} disabled={busy} options={[
            { value: 'auto', label: t('moduleConfig.sauce.engineAuto') },
            { value: 'tracemoe', label: 'trace.moe' },
            { value: 'saucenao', label: 'SauceNAO' },
            { value: 'iqdb', label: 'IQDB' },
          ]} onChange={value => { setDefaultEngine(value as SauceEngineMode); setSaved(false); }} />
        </div>
        <ProviderKeyField
          id="sauce-saucenao-key"
          label={t('moduleConfig.sauce.saucenaoKey')}
          source={config.saucenaoKeySource ?? (config.hasSaucenaoKey ? 'saved' : 'none')}
          value={saucenaoKey}
          maxLength={256}
          busy={busy}
          full
          placeholder={config.hasSaucenaoKey ? t('moduleConfig.providerKeepPlaceholder') : ''}
          onChange={v => { setSaucenaoKey(v); setSaved(false); }}
          onClear={() => clearKeyNow('saucenao')}
        />
        <ProviderKeyField
          id="sauce-tracemoe-key"
          label={t('moduleConfig.sauce.tracemoeKey')}
          source={config.tracemoeKeySource ?? (config.hasTracemoeKey ? 'saved' : 'none')}
          value={tracemoeKey}
          maxLength={256}
          busy={busy}
          full
          placeholder={config.hasTracemoeKey ? t('moduleConfig.providerKeepPlaceholder') : ''}
          onChange={v => { setTracemoeKey(v); setSaved(false); }}
          onClear={() => clearKeyNow('tracemoe')}
        />
      </div>
      <SaveFooter dirty={dirty} busy={busy} />
    </form>
  </section>;
}

export function ModuleConfigPage({ moduleId, onDirty, timeZone = DEFAULT_BOT_TIME_ZONE, isAdmin = true }: { moduleId: string; onDirty(dirty: boolean): void; timeZone?: string; isAdmin?: boolean }) {
  if (!isAdmin) {
    switch (moduleId) {
      case 'rss': return <RssConfig onDirty={onDirty} isAdmin={false} />;
      case 'remind': return <RemindConfig onDirty={onDirty} timeZone={timeZone} />;
      case 'weather': return <WeatherConfig onDirty={onDirty} isAdmin={false} />;
      case 'subconv': return <SubconvConfig onDirty={onDirty} />;
      case 'moderation': return <ModerationConfig onDirty={onDirty} isAdmin={false} />;
      default: return null;
    }
  }
  switch (moduleId) {
    case 'alias': return <AliasConfig onDirty={onDirty} />;
    case 'rss': return <RssConfig onDirty={onDirty} isAdmin />;
    case 'rate': return <RateConfig onDirty={onDirty} />;
    case 'weather': return <WeatherConfig onDirty={onDirty} isAdmin />;
    case 'subconv': return <SubconvConfig onDirty={onDirty} />;
    case 'relay': return <RelayConfig onDirty={onDirty} timeZone={timeZone} />;
    case 'moderation': return <ModerationConfig onDirty={onDirty} />;
    case 'shuo': return <ShuoConfig onDirty={onDirty} />;
    case 'remind': return <RemindConfig onDirty={onDirty} timeZone={timeZone} />;
    case 'emby': return <EmbyConfig onDirty={onDirty} />;
    case 'sauce': return <SauceConfig onDirty={onDirty} />;
    case 'mail': return <MailPanel onDirty={onDirty} timeZone={timeZone} />;
    default: return null;
  }
}
