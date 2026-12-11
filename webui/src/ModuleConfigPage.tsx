import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { supportedLocales, type Confirmation, type GroupPage, type Locale } from '../../shared/schemas';
import type { AliasSnapshot } from '../../shared/schemas/alias';
import type { ModerationSettings, ModerationSnapshot } from '../../shared/schemas/moderation';
import type { RelayContactList, RelayHistory, RelaySettings } from '../../shared/schemas/relay';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import type { RssList, RssRecommendations, RssSubscriptionView } from '../../shared/schemas/rss';
import type { ShuoSettings, ShuoSettingsSnapshot } from '../../shared/schemas/shuo';
import {
  subconvBooleanFields, subconvPresets, subconvTargets, subconvTriStateFields,
  type SubconvSettings, type SubconvSnapshot,
} from '../../shared/schemas/subconv';
import type { RateProviderConfig } from '../../shared/schemas/rate';
import type { WeatherLocation, WeatherProviderConfig } from '../../shared/schemas/weather';
import { action, ApiError, errorCode, query } from './api';
import { ConfirmDialog } from './ConfirmDialog';

const commonCommands = ['start', 'help', 'status', 'lang', 'rss', 'rate', 'weather', 'sticker', 'subconv', 'relay', 'shuo', 'mod', 'ai', 'alias'];

function splitKeywords(text: string): string[] {
  return [...new Set(text.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean))].slice(0, 20);
}

function AliasConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [data, setData] = useState<AliasSnapshot>();
  const [command, setCommand] = useState('weather');
  const [alias, setAlias] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  async function load() {
    setError(undefined);
    try { setData(await query<AliasSnapshot>('/api/alias')); }
    catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(); onDirty(false); }, [onDirty]);

  async function addAlias(event: React.FormEvent) {
    event.preventDefault();
    if (!data || busy || !alias.trim()) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await query('/api/alias/add', 'POST', { command: command.trim(), alias: alias.trim(), revision: data.revision });
      setAlias(''); onDirty(false); setSaved(true);
      await load();
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function removeAlias(cmd: string, name: string) {
    if (!data || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await query('/api/alias/remove', 'POST', { command: cmd, alias: name, revision: data.revision });
      setSaved(true);
      await load();
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!data) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  const entries = Object.entries(data.aliases).filter(([, list]) => list.length > 0);
  return <section className="ai-panel">
    <h2>{t('modules.aliasName')}</h2>
    <p className="help">{t('modules.aliasDescription')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <form className="ai-form-grid" onSubmit={event => void addAlias(event)}>
      <div>
        <label htmlFor="alias-command">{t('moduleConfig.alias.command')}</label>
        <select id="alias-command" value={command} disabled={busy} onChange={event => setCommand(event.target.value)}>
          {commonCommands.map(cmd => <option key={cmd} value={cmd}>/{cmd}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="alias-name">{t('moduleConfig.alias.name')}</label>
        <input id="alias-name" value={alias} disabled={busy} placeholder="tq" onChange={event => { setAlias(event.target.value); onDirty(Boolean(event.target.value.trim())); setSaved(false); }} />
      </div>
      <div className="full">
        <button type="submit" className="primary" disabled={busy || !alias.trim()}>{t('moduleConfig.alias.add')}</button>
      </div>
    </form>
    {entries.length ? <div className="table-scroll"><table>
      <thead><tr><th>{t('moduleConfig.alias.command')}</th><th>{t('moduleConfig.alias.aliases')}</th></tr></thead>
      <tbody>{entries.map(([cmd, list]) => <tr key={cmd}>
        <th scope="row"><code>/{cmd}</code></th>
        <td><div className="ai-pill-row">{list.map(item => <button key={item} type="button" className="text-button" disabled={busy} onClick={() => void removeAlias(cmd, item)}>/{item} <span className="danger-glyph" aria-hidden="true">×</span></button>)}</div></td>
      </tr>)}</tbody>
    </table></div> : <p className="help">{t('moduleConfig.alias.empty')}</p>}
  </section>;
}

function RssConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [data, setData] = useState<RssList>();
  const [recs, setRecs] = useState<RssRecommendations['items']>([]);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [silent, setSilent] = useState(true);
  const [includeText, setIncludeText] = useState('');
  const [excludeText, setExcludeText] = useState('');
  const [editing, setEditing] = useState<RssSubscriptionView>();
  const [editInclude, setEditInclude] = useState('');
  const [editExclude, setEditExclude] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  async function load(targetPage = page) {
    setError(undefined);
    try {
      const [list, recommended] = await Promise.all([
        query<RssList>(`/api/rss?page=${targetPage}`),
        query<RssRecommendations>('/api/rss/recommendations').catch(() => ({ items: [] })),
      ]);
      setData(list);
      setRecs(recommended.items);
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(page); onDirty(false); }, [page, onDirty]);

  async function quickAdd(feedUrl: string) {
    if (busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await query('/api/rss', 'POST', { url: feedUrl, silent });
      setSaved(true); await load(0); setPage(0);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function addFeed(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !url.trim()) return;
    setBusy(true); setError(undefined); setSaved(false);
    const include = splitKeywords(includeText);
    const exclude = splitKeywords(excludeText);
    try {
      await query('/api/rss', 'POST', {
        url: url.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        silent,
        ...(include.length || exclude.length ? { filters: { include, exclude } } : {}),
      });
      setUrl(''); setTitle(''); setIncludeText(''); setExcludeText(''); onDirty(false); setSaved(true);
      await load(0); setPage(0);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function toggleField(item: RssSubscriptionView, patch: { paused?: boolean; silent?: boolean }) {
    if (busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await query('/api/rss', 'PUT', { id: item.id, revision: item.revision, ...patch });
      setSaved(true); await load(page);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function saveFilters(event: React.FormEvent) {
    event.preventDefault();
    if (!editing || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    const include = splitKeywords(editInclude);
    const exclude = splitKeywords(editExclude);
    try {
      await query('/api/rss', 'PUT', {
        id: editing.id, revision: editing.revision,
        filters: include.length || exclude.length ? { include, exclude } : null,
      });
      setEditing(undefined); setSaved(true); await load(page);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function removeFeed(item: RssSubscriptionView) {
    if (busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await query('/api/rss/remove', 'POST', { id: item.id, revision: item.revision });
      if (editing?.id === item.id) setEditing(undefined);
      setSaved(true); await load(page);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!data) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load(page)}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  return <section className="ai-panel">
    <h2>{t('rss.name')}</h2>
    <p className="help">{t('moduleConfig.rss.help')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <form className="ai-form-grid" onSubmit={event => void addFeed(event)}>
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
      <div>
        <label htmlFor="rss-inc">{t('moduleConfig.rss.include')}</label>
        <input id="rss-inc" value={includeText} disabled={busy} placeholder="AI, Release" onChange={event => setIncludeText(event.target.value)} />
      </div>
      <div>
        <label htmlFor="rss-exc">{t('moduleConfig.rss.exclude')}</label>
        <input id="rss-exc" value={excludeText} disabled={busy} placeholder="广告, 推广" onChange={event => setExcludeText(event.target.value)} />
      </div>
      <div className="full">
        <button type="submit" className="primary" disabled={busy || !url.trim()}>{t('moduleConfig.rss.add')}</button>
      </div>
    </form>

    {recs.length > 0 && <div className="log-line" style={{ marginTop: 16 }}>
      <p className="help" style={{ marginBottom: 10 }}>{t('moduleConfig.rss.recommended')}</p>
      <div className="ai-preset-chips" style={{ marginBottom: 0 }}>
        {recs.map(rec => <button key={rec.url} type="button" disabled={busy} onClick={() => void quickAdd(rec.url)}>+ {rec.title}</button>)}
      </div>
    </div>}

    {editing && <form className="ai-form-grid log-line" style={{ marginTop: 16 }} onSubmit={event => void saveFilters(event)}>
      <div className="full"><strong>{t('moduleConfig.rss.editFilters', { title: editing.title || editing.url })}</strong></div>
      <div>
        <label htmlFor="rss-edit-inc">{t('moduleConfig.rss.include')}</label>
        <input id="rss-edit-inc" value={editInclude} disabled={busy} onChange={event => setEditInclude(event.target.value)} />
      </div>
      <div>
        <label htmlFor="rss-edit-exc">{t('moduleConfig.rss.exclude')}</label>
        <input id="rss-edit-exc" value={editExclude} disabled={busy} onChange={event => setEditExclude(event.target.value)} />
      </div>
      <div className="full ai-pill-row">
        <button type="submit" className="primary" disabled={busy}>{t('common:actions.save')}</button>
        <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>{t('common:actions.cancel')}</button>
      </div>
    </form>}

    {data.items.length ? <div className="table-scroll"><table>
      <thead><tr><th>{t('moduleConfig.rss.feed')}</th><th>{t('moduleConfig.rss.filters')}</th><th>{t('groups.actions')}</th></tr></thead>
      <tbody>{data.items.map(item => <tr key={item.id}>
        <th scope="row"><span>{item.title || item.id}</span><p className="help mono">{item.url}</p></th>
        <td>
          <span className="help">
            {item.filters?.include.length ? `+ ${item.filters.include.join(', ')}` : ''}
            {item.filters?.include.length && item.filters?.exclude.length ? ' / ' : ''}
            {item.filters?.exclude.length ? `- ${item.filters.exclude.join(', ')}` : ''}
            {!item.filters?.include.length && !item.filters?.exclude.length ? '—' : ''}
          </span>
        </td>
        <td><div className="ai-pill-row">
          <button type="button" disabled={busy} onClick={() => void toggleField(item, { paused: !item.paused })}>{t(item.paused ? 'moduleConfig.rss.resume' : 'moduleConfig.rss.pause')}</button>
          <button type="button" disabled={busy} onClick={() => void toggleField(item, { silent: !item.silent })}>{t(item.silent ? 'moduleConfig.rss.unmute' : 'moduleConfig.rss.silent')}</button>
          <button type="button" disabled={busy} onClick={() => { setEditing(item); setEditInclude((item.filters?.include ?? []).join(', ')); setEditExclude((item.filters?.exclude ?? []).join(', ')); }}>{t('moduleConfig.rss.filters')}</button>
          <button type="button" className="danger-text" disabled={busy} onClick={() => void removeFeed(item)}>{t('common:actions.delete')}</button>
        </div></td>
      </tr>)}</tbody>
    </table></div> : <p className="help">{t('moduleConfig.rss.empty')}</p>}
    <div className="pagination">
      <button type="button" disabled={page === 0 || busy} onClick={() => setPage(v => v - 1)}>{t('common:actions.previous')}</button>
      <span>{t('groups.page', { page: page + 1, pages: Math.max(1, Math.ceil(data.total / data.pageSize)) })}</span>
      <button type="button" disabled={(page + 1) * data.pageSize >= data.total || busy} onClick={() => setPage(v => v + 1)}>{t('common:actions.next')}</button>
    </div>
  </section>;
}

function ProviderSourceBadge({ source }: { source: 'saved' | 'env' | 'none' }) {
  const { t } = useTranslation();
  return <span className={`state-badge ${source === 'none' ? '' : 'state-running'}`}>
    {t(`moduleConfig.providerSource.${source}`)}
  </span>;
}

function RateConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<RateProviderConfig>();
  const [keyInput, setKeyInput] = useState('');
  const [coinGeckoInput, setCoinGeckoInput] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(undefined);
    try { setConfig(await query<RateProviderConfig>('/api/rate/provider')); }
    catch (failure) { setError(errorCode(failure)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const dirty = Boolean(keyInput.trim() || coinGeckoInput.trim());
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!config || busy || !dirty) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const payload: { revision: number; exchangeRateKey?: string; coinGeckoKey?: string } = { revision: config.revision };
      if (keyInput.trim()) payload.exchangeRateKey = keyInput.trim();
      if (coinGeckoInput.trim()) payload.coinGeckoKey = coinGeckoInput.trim();
      const next = await query<RateProviderConfig>('/api/rate/provider', 'PUT', payload);
      setConfig(next); setKeyInput(''); setCoinGeckoInput(''); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function clearSaved(target: 'exchangeRate' | 'coinGecko') {
    if (!config || busy) return;
    if (target === 'exchangeRate' && config.exchangeRateSource !== 'saved') return;
    if (target === 'coinGecko' && config.coinGeckoSource !== 'saved') return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const payload = target === 'exchangeRate'
        ? { revision: config.revision, exchangeRateKey: null }
        : { revision: config.revision, coinGeckoKey: null };
      const next = await query<RateProviderConfig>('/api/rate/provider', 'PUT', payload);
      setConfig(next);
      if (target === 'exchangeRate') setKeyInput(''); else setCoinGeckoInput('');
      setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!config) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  return <section className="ai-panel">
    <h2>{t('rate.name')}</h2>
    <p className="help">{t('moduleConfig.rate.help')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <form noValidate onSubmit={event => void save(event)}>
      <div className="ai-form-grid">
        <div className="full">
          <label className="field-label-row" htmlFor="rate-api-key">
            <span>{t('moduleConfig.rate.apiKey')}</span>
            <ProviderSourceBadge source={config.exchangeRateSource} />
          </label>
          <input id="rate-api-key" type="password" autoComplete="new-password" value={keyInput} disabled={busy}
            placeholder={config.exchangeRateConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'ExchangeRate-API Key'}
            onChange={event => { setKeyInput(event.target.value); setSaved(false); }} />
          <p className="help">{t('moduleConfig.rate.apiKeyHelp')}</p>
        </div>
        <div className="full">
          <label className="field-label-row" htmlFor="rate-coingecko-key">
            <span>{t('moduleConfig.rate.coinGeckoKey')}</span>
            <ProviderSourceBadge source={config.coinGeckoSource} />
          </label>
          <input id="rate-coingecko-key" type="password" autoComplete="new-password" value={coinGeckoInput} disabled={busy}
            placeholder={config.coinGeckoConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'CoinGecko Demo API Key'}
            onChange={event => { setCoinGeckoInput(event.target.value); setSaved(false); }} />
          <p className="help">{t('moduleConfig.rate.coinGeckoKeyHelp')}</p>
        </div>
      </div>
      <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
        <div className="button-row">
          {config.exchangeRateSource === 'saved' && <button type="button" className="danger-text" disabled={busy} onClick={() => void clearSaved('exchangeRate')}>{t('moduleConfig.providerClearSaved')} (ExchangeRate)</button>}
          {config.coinGeckoSource === 'saved' && <button type="button" className="danger-text" disabled={busy} onClick={() => void clearSaved('coinGecko')}>{t('moduleConfig.providerClearSaved')} (CoinGecko)</button>}
        </div>
        <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
      </div>
    </form>
  </section>;
}

function WeatherConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState<{ revision: number; location: WeatherLocation | null }>();
  const [provider, setProvider] = useState<WeatherProviderConfig>();
  const [searchText, setSearchText] = useState('');
  const [results, setResults] = useState<WeatherLocation[]>([]);
  const [qweatherHost, setQweatherHost] = useState('');
  const [qweatherKey, setQweatherKey] = useState('');
  const [openWeatherKey, setOpenWeatherKey] = useState('');
  const [openMeteo, setOpenMeteo] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  async function load() {
    setError(undefined);
    try {
      const [def, prov] = await Promise.all([
        query<{ revision: number; location: WeatherLocation | null }>('/api/weather/default'),
        query<WeatherProviderConfig>('/api/weather/provider'),
      ]);
      setCurrent(def);
      setProvider(prov);
      setQweatherHost(prov.qweatherHost);
      setOpenMeteo(prov.openMeteo);
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(); onDirty(false); }, [onDirty]);

  const providerDirty = Boolean(provider && (
    qweatherKey.trim() !== ''
    || openWeatherKey.trim() !== ''
    || qweatherHost.trim() !== provider.qweatherHost
    || openMeteo !== provider.openMeteo
  ));
  useEffect(() => { onDirty(providerDirty || Boolean(searchText.trim())); }, [providerDirty, searchText, onDirty]);

  async function search(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !searchText.trim()) return;
    setBusy(true); setError(undefined);
    try {
      const res = await query<{ locations: WeatherLocation[] }>('/api/weather/search', 'POST', { query: searchText.trim() });
      setResults(res.locations);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function applyDefault(location: WeatherLocation | null) {
    if (!current || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<{ revision: number; location: WeatherLocation | null }>('/api/weather/default', 'PUT', { revision: current.revision, location });
      setCurrent(next); setResults([]); setSearchText(''); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function saveProvider(event: React.FormEvent) {
    event.preventDefault();
    if (!provider || busy || !providerDirty) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const body: Record<string, unknown> = { revision: provider.revision, openMeteo };
      if (qweatherKey.trim()) body.qweatherKey = qweatherKey.trim();
      if (openWeatherKey.trim()) body.openWeatherKey = openWeatherKey.trim();
      if (qweatherHost.trim() !== provider.qweatherHost) body.qweatherHost = qweatherHost.trim() ? qweatherHost.trim() : null;
      const next = await query<WeatherProviderConfig>('/api/weather/provider', 'PUT', body);
      setProvider(next); setQweatherHost(next.qweatherHost); setOpenMeteo(next.openMeteo);
      setQweatherKey(''); setOpenWeatherKey(''); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function clearProviderField(field: 'openWeatherKey' | 'qweatherKey' | 'qweatherHost') {
    if (!provider || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<WeatherProviderConfig>('/api/weather/provider', 'PUT', { revision: provider.revision, [field]: null });
      setProvider(next); setQweatherHost(next.qweatherHost); setOpenMeteo(next.openMeteo);
      if (field === 'qweatherKey') setQweatherKey('');
      if (field === 'openWeatherKey') setOpenWeatherKey('');
      setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!current || !provider) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  return <section className="ai-panel">
    <h2>{t('weather.name')}</h2>
    <p className="help">{t('moduleConfig.weather.help')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <p><strong>{t('moduleConfig.weather.current')}:</strong> {current.location ? current.location.label : t('moduleConfig.weather.none')}</p>
    {current.location && <p><button type="button" className="danger-text" disabled={busy} onClick={() => void applyDefault(null)}>{t('moduleConfig.weather.clear')}</button></p>}
    <form className="ai-form-grid" onSubmit={event => void search(event)}>
      <div>
        <label htmlFor="weather-search-input">{t('moduleConfig.weather.searchLabel')}</label>
        <input id="weather-search-input" value={searchText} disabled={busy} placeholder="Tokyo / 北京" onChange={event => { setSearchText(event.target.value); setSaved(false); }} />
      </div>
      <div style={{ alignSelf: 'end' }}>
        <button type="submit" className="primary" disabled={busy || !searchText.trim()}>{t('moduleConfig.weather.searchButton')}</button>
      </div>
    </form>
    {results.length > 0 && <div className="table-scroll"><table>
      <tbody>{results.map(loc => <tr key={loc.id}>
        <th scope="row">{loc.label}</th>
        <td><button type="button" disabled={busy} onClick={() => void applyDefault(loc)}>{t('moduleConfig.weather.setDefault')}</button></td>
      </tr>)}</tbody>
    </table></div>}

    <hr style={{ margin: '24px 0', border: 0, borderTop: '1px solid var(--line)' }} />
    <h3>{t('moduleConfig.weather.providersTitle')}</h3>
    <p className="help">{t('moduleConfig.weather.providersHelp')}</p>
    <form noValidate onSubmit={event => void saveProvider(event)}>
      <div className="ai-check-row" style={{ marginBottom: 14 }}>
        <label>
          <input type="checkbox" checked={openMeteo} disabled={busy} onChange={event => { setOpenMeteo(event.target.checked); setSaved(false); }} />
          {t('moduleConfig.weather.openMeteo')}
        </label>
      </div>
      <div className="ai-form-grid">
        <div>
          <label className="field-label-row" htmlFor="weather-qw-host">
            <span>{t('moduleConfig.weather.qweatherHost')}</span>
            <ProviderSourceBadge source={provider.qweatherHostSource} />
          </label>
          <input id="weather-qw-host" value={qweatherHost} disabled={busy} placeholder="abc.re.qweatherapi.com"
            onChange={event => { setQweatherHost(event.target.value); setSaved(false); }} />
          {provider.qweatherHostSource === 'saved' && <button type="button" className="text-button danger-text" disabled={busy} onClick={() => void clearProviderField('qweatherHost')}>{t('moduleConfig.providerClearSaved')}</button>}
        </div>
        <div>
          <label className="field-label-row" htmlFor="weather-qw-key">
            <span>{t('moduleConfig.weather.qweatherKey')}</span>
            <ProviderSourceBadge source={provider.qweatherKeySource} />
          </label>
          <input id="weather-qw-key" type="password" autoComplete="new-password" value={qweatherKey} disabled={busy}
            placeholder={provider.qweatherKeyConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'QWeather API Key'}
            onChange={event => { setQweatherKey(event.target.value); setSaved(false); }} />
          {provider.qweatherKeySource === 'saved' && <button type="button" className="text-button danger-text" disabled={busy} onClick={() => void clearProviderField('qweatherKey')}>{t('moduleConfig.providerClearSaved')}</button>}
        </div>
        <div className="full">
          <label className="field-label-row" htmlFor="weather-ow-key">
            <span>{t('moduleConfig.weather.openWeatherKey')}</span>
            <ProviderSourceBadge source={provider.openWeatherSource} />
          </label>
          <input id="weather-ow-key" type="password" autoComplete="new-password" value={openWeatherKey} disabled={busy}
            placeholder={provider.openWeatherConfigured ? t('moduleConfig.providerKeepPlaceholder') : 'OpenWeatherMap API Key'}
            onChange={event => { setOpenWeatherKey(event.target.value); setSaved(false); }} />
          {provider.openWeatherSource === 'saved' && <button type="button" className="text-button danger-text" disabled={busy} onClick={() => void clearProviderField('openWeatherKey')}>{t('moduleConfig.providerClearSaved')}</button>}
        </div>
      </div>
      <div className="form-footer" data-dirty={providerDirty ? 'true' : undefined}>
        <span className="help">{providerDirty ? t('state.unsaved') : ''}</span>
        <button type="submit" className="primary" disabled={busy || !providerDirty}>{t('common:actions.save')}</button>
      </div>
    </form>
  </section>;
}

function SubconvConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<SubconvSnapshot>();
  const [draft, setDraft] = useState<SubconvSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  async function load() {
    setError(undefined);
    try {
      const value = await query<SubconvSnapshot>('/api/subconv/settings');
      setSnapshot(value); setDraft(structuredClone(value.settings));
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(); onDirty(false); }, [onDirty]);

  const dirty = Boolean(snapshot && draft && JSON.stringify(snapshot.settings) !== JSON.stringify(draft));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot || !draft || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<SubconvSnapshot>('/api/subconv/settings', 'PUT', { revision: snapshot.revision, settings: draft });
      setSnapshot(next); setDraft(structuredClone(next.settings)); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function reset() {
    if (!snapshot || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<SubconvSnapshot>('/api/subconv/settings/reset', 'POST', { revision: snapshot.revision });
      setSnapshot(next); setDraft(structuredClone(next.settings)); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!snapshot || !draft) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  const updateOptions = <K extends keyof SubconvSettings['options']>(key: K, value: SubconvSettings['options'][K]) => {
    setDraft(current => current ? { ...current, options: { ...current.options, [key]: value } } : current);
    setSaved(false);
  };

  return <form className="ai-panel" noValidate onSubmit={event => void save(event)}>
    <h2>{t('subconv.name')}</h2>
    <p className="help">{t('subconv.description')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <div className="ai-form-grid">
      <div className="full">
        <label htmlFor="subconv-backend">{t('moduleConfig.subconv.backend')}</label>
        <input id="subconv-backend" type="url" value={draft.backend} disabled={busy} placeholder="https://sub.example.com/sub" onChange={event => { setDraft({ ...draft, backend: event.target.value }); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="subconv-target">{t('moduleConfig.subconv.target')}</label>
        <select id="subconv-target" value={draft.options.target} disabled={busy} onChange={event => updateOptions('target', event.target.value as SubconvSettings['options']['target'])}>
          {subconvTargets.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="subconv-preset">{t('moduleConfig.subconv.preset')}</label>
        <select id="subconv-preset" value={subconvPresets.find(item => item.url === draft.options.remoteConfig)?.id ?? ''} disabled={busy}
          onChange={event => { const found = subconvPresets.find(item => item.id === event.target.value); if (found) updateOptions('remoteConfig', found.url); }}>
          <option value="">{t('moduleConfig.subconv.customPreset')}</option>
          {subconvPresets.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </div>
      <div className="full">
        <label htmlFor="subconv-remote">{t('moduleConfig.subconv.remoteConfig')}</label>
        <input id="subconv-remote" type="url" value={draft.options.remoteConfig} disabled={busy} onChange={event => updateOptions('remoteConfig', event.target.value)} />
      </div>
      <div>
        <label htmlFor="subconv-include">{t('moduleConfig.subconv.include')}</label>
        <input id="subconv-include" value={draft.options.include} disabled={busy} onChange={event => updateOptions('include', event.target.value)} />
      </div>
      <div>
        <label htmlFor="subconv-exclude">{t('moduleConfig.subconv.exclude')}</label>
        <input id="subconv-exclude" value={draft.options.exclude} disabled={busy} onChange={event => updateOptions('exclude', event.target.value)} />
      </div>
      <div>
        <label htmlFor="subconv-filename">{t('moduleConfig.subconv.filename')}</label>
        <input id="subconv-filename" value={draft.options.filename} disabled={busy} onChange={event => updateOptions('filename', event.target.value)} />
      </div>
      {subconvTriStateFields.map(field => <div key={field}>
        <label htmlFor={`subconv-${field}`}>{field.toUpperCase()}</label>
        <select id={`subconv-${field}`} value={draft.options[field] === null ? 'default' : draft.options[field] ? 'true' : 'false'} disabled={busy}
          onChange={event => updateOptions(field, event.target.value === 'default' ? null : event.target.value === 'true')}>
          <option value="default">{t('moduleConfig.subconv.triDefault')}</option>
          <option value="true">{t('common:yes')}</option>
          <option value="false">{t('common:no')}</option>
        </select>
      </div>)}
    </div>
    <div className="ai-check-row" style={{ marginTop: 12 }}>
      {subconvBooleanFields.map(field => <label key={field}>
        <input type="checkbox" checked={draft.options[field]} disabled={busy} onChange={event => updateOptions(field, event.target.checked)} />
        {t(`moduleConfig.subconv.flags.${field}`)}
      </label>)}
    </div>
    <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
      <button type="button" className="danger-text" disabled={busy} onClick={() => void reset()}>{t('moduleConfig.subconv.reset')}</button>
      <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
    </div>
  </form>;
}

function RelayConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<RelaySettings>();
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [contacts, setContacts] = useState<RelayContactList>();
  const [contactPage, setContactPage] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const [history, setHistory] = useState<RelayHistory>();
  const [historyPage, setHistoryPage] = useState(0);
  const [historyError, setHistoryError] = useState<string>();

  const loadContacts = useCallback(async (page: number) => {
    try { setContacts(await query<RelayContactList>(`/api/relay/contacts?page=${page}`)); }
    catch { setContacts(undefined); }
  }, []);

  const loadHistory = useCallback(async (id: string, page: number) => {
    setHistoryError(undefined);
    try { setHistory(await query<RelayHistory>(`/api/relay/contacts/${encodeURIComponent(id)}/history?page=${page}`)); }
    catch (failure) { setHistoryError(errorCode(failure)); }
  }, []);

  async function load() {
    setError(undefined);
    try {
      const value = await query<RelaySettings>('/api/relay/settings');
      setData(value); setEnabled(value.enabled);
      if (value.ownerBound) await loadContacts(contactPage);
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(); onDirty(false); }, [onDirty]);
  useEffect(() => { if (data?.ownerBound) void loadContacts(contactPage); }, [data?.ownerBound, contactPage, loadContacts]);
  useEffect(() => { if (selectedId) void loadHistory(selectedId, historyPage); }, [selectedId, historyPage, loadHistory]);
  const dirty = Boolean(data && enabled !== data.enabled);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!data || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<RelaySettings>('/api/relay/settings', 'PUT', { enabled, revision: data.revision });
      setData(next); setEnabled(next.enabled); setSaved(true);
      if (next.ownerBound) await loadContacts(contactPage);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!data) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  return <div className="ai-panel">
    <form onSubmit={event => void save(event)}>
      <h2>{t('modules.relayName')}</h2>
      <p className="help">{t('modules.relayDescription')}</p>
      {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
      {saved && <p role="status" className="notice">{t('state.saved')}</p>}
      <div className="ai-check-row" style={{ marginBottom: 12 }}>
        <label><input type="checkbox" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setSaved(false); }} />{t('moduleConfig.relay.enabled')}</label>
      </div>
      <p className="help">{t(data.ownerBound ? 'moduleConfig.relay.ownerBound' : 'moduleConfig.relay.ownerUnbound')}</p>
      <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
        <span className="help">{dirty ? t('state.unsaved') : ''}</span>
        <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
      </div>
    </form>
    {data.ownerBound && <section className="log-line">
      <h2>{t('moduleConfig.relay.contactsTitle')}</h2>
      {contacts && contacts.items.length ? <>
        <div className="table-scroll"><table>
          <thead><tr><th>{t('moduleConfig.relay.visitor')}</th><th>{t('status.state')}</th><th>{t('groups.actions')}</th></tr></thead>
          <tbody>{contacts.items.map(item => <tr key={item.id}>
            <th scope="row"><span>{item.visitor.name}</span>{item.visitor.username && <span className="help"> @{item.visitor.username}</span>} <code>{item.visitor.id}</code></th>
            <td>{t(`bot:relay.states.${item.status}`)}</td>
            <td><button type="button" onClick={() => { setSelectedId(item.id); setHistoryPage(0); }}>{t('moduleConfig.relay.viewHistory')}</button></td>
          </tr>)}</tbody>
        </table></div>
        <div className="pagination">
          <button type="button" disabled={contactPage === 0} onClick={() => setContactPage(value => Math.max(0, value - 1))}>{t('common:actions.previous')}</button>
          <span>{t('groups.page', { page: contacts.page + 1, pages: contacts.totalPages })}</span>
          <button type="button" disabled={contacts.page + 1 >= contacts.totalPages} onClick={() => setContactPage(value => value + 1)}>{t('common:actions.next')}</button>
        </div>
      </> : <p className="help">{t('moduleConfig.relay.noContacts')}</p>}
    </section>}
    {selectedId && <section className="log-line">
      <div className="section-tools">
        <h2>{history ? `${t('moduleConfig.relay.historyTitle')} · ${history.contact.visitor.name}` : t('moduleConfig.relay.historyTitle')}</h2>
        <button type="button" onClick={() => { setSelectedId(undefined); setHistory(undefined); }}>{t('common:actions.cancel')}</button>
      </div>
      {historyError && <p role="alert" className="notice error">{t(`common:errors.${historyError}`)}</p>}
      {history ? (history.items.length ? <>
        <div className="table-scroll"><table>
          <thead><tr><th>{t('moduleConfig.relay.sender')}</th><th>{t('moduleConfig.relay.message')}</th><th>{t('moduleConfig.relay.time')}</th></tr></thead>
          <tbody>{history.items.map((entry, idx) => <tr key={`${entry.at}-${idx}`}>
            <th scope="row">{t(entry.sender === 'owner' ? 'moduleConfig.relay.senderOwner' : 'moduleConfig.relay.senderVisitor')}</th>
            <td>{entry.text}</td>
            <td><time dateTime={new Date(entry.at).toISOString()}>{formatDateTime(entry.at, i18n.language, DEFAULT_BOT_TIME_ZONE, { dateStyle: 'short', timeStyle: 'short' })}</time></td>
          </tr>)}</tbody>
        </table></div>
        <div className="pagination">
          <button type="button" disabled={history.page + 1 >= history.totalPages} onClick={() => setHistoryPage(value => value + 1)}>{t('common:actions.previous')}</button>
          <span>{t('groups.page', { page: history.page + 1, pages: history.totalPages })}</span>
          <button type="button" disabled={history.page === 0} onClick={() => setHistoryPage(value => Math.max(0, value - 1))}>{t('common:actions.next')}</button>
        </div>
      </> : <p className="help">{t('moduleConfig.relay.noHistory')}</p>) : !historyError && <p className="loading" role="status">{t('state.loading')}</p>}
    </section>}
  </div>;
}

function ModerationConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<GroupPage['items']>();
  const [chatId, setChatId] = useState<number>();
  const [snapshot, setSnapshot] = useState<ModerationSnapshot>();
  const [draft, setDraft] = useState<ModerationSettings>();
  const [keywordsText, setKeywordsText] = useState('');
  const [blockedText, setBlockedText] = useState('');
  const [allowedText, setAllowedText] = useState('');
  const [exemptText, setExemptText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  async function loadGroups() {
    setError(undefined);
    try {
      const page = await query<GroupPage>('/api/groups?page=0');
      setGroups(page.items);
      if (page.items[0] && chatId === undefined) setChatId(page.items[0].id);
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void loadGroups(); onDirty(false); }, [onDirty]);

  async function loadGroup(targetId: number) {
    setError(undefined); setSaved(false);
    try {
      const value = await query<ModerationSnapshot>(`/api/moderation/${targetId}/settings`);
      setSnapshot(value);
      setDraft(structuredClone(value.settings));
      setKeywordsText(value.settings.rules.keywordGroups.map(group => group.join(', ')).join('\n'));
      setBlockedText(value.settings.rules.blockedDomains.join(', '));
      setAllowedText(value.settings.rules.allowedDomains.join(', '));
      setExemptText(value.settings.rules.exemptUserIds.join(', '));
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { if (chatId !== undefined) void loadGroup(chatId); }, [chatId]);

  function buildSettings(): ModerationSettings | undefined {
    if (!draft) return undefined;
    const keywordGroups = keywordsText.split('\n').map(line => line.split(/[,，]+/).map(item => item.trim()).filter(Boolean)).filter(group => group.length > 0);
    const blockedDomains = blockedText.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
    const allowedDomains = allowedText.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
    const exemptUserIds = [...new Set(exemptText.split(/[\s,，]+/).map(item => Number(item.trim())).filter(n => Number.isSafeInteger(n) && n > 0))];
    return {
      ...draft,
      rules: { ...draft.rules, keywordGroups, blockedDomains, allowedDomains, exemptUserIds },
    };
  }

  const candidate = buildSettings();
  const dirty = Boolean(snapshot && candidate && JSON.stringify(snapshot.settings) !== JSON.stringify(candidate));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot || !candidate || chatId === undefined || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<ModerationSnapshot>(`/api/moderation/${chatId}/settings`, 'PUT', { revision: snapshot.revision, settings: candidate });
      setSnapshot(next); setDraft(structuredClone(next.settings)); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function resumeGroup() {
    if (!snapshot || chatId === undefined || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const next = await query<ModerationSnapshot>(`/api/moderation/${chatId}/resume`, 'POST', { revision: snapshot.revision });
      setSnapshot(next); setDraft(structuredClone(next.settings)); setSaved(true);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  if (!groups) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void loadGroups()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  if (!groups.length) return <section className="ai-panel"><h2>{t('modules.moderationName')}</h2><p className="help">{t('moduleConfig.moderation.noGroups')}</p></section>;

  return <section className="ai-panel">
    <h2>{t('modules.moderationName')}</h2>
    <p className="help">{t('modules.moderationDescription')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <div style={{ marginBottom: 16 }}>
      <label htmlFor="mod-group-select">{t('moduleConfig.moderation.group')}</label>
      <select id="mod-group-select" value={chatId ?? ''} disabled={busy} onChange={event => setChatId(Number(event.target.value))}>
        {groups.map(group => <option key={group.id} value={group.id}>{group.title || group.id} ({group.id})</option>)}
      </select>
    </div>
    {snapshot && draft && <form noValidate onSubmit={event => void save(event)}>
      {snapshot.paused && <p className="notice error">{t('moduleConfig.moderation.paused')} <button type="button" disabled={busy} onClick={() => void resumeGroup()}>{t('moduleConfig.moderation.resume')}</button></p>}
      <div className="ai-form-grid">
        <div className="ai-check-row full">
          <label><input type="checkbox" checked={draft.listening} disabled={busy} onChange={event => setDraft({ ...draft, listening: event.target.checked })} />{t('moduleConfig.moderation.listening')}</label>
          <label><input type="checkbox" checked={draft.rules.enabled} disabled={busy} onChange={event => setDraft({ ...draft, rules: { ...draft.rules, enabled: event.target.checked } })} />{t('moduleConfig.moderation.rules')}</label>
          <label><input type="checkbox" checked={draft.rules.blockInvites} disabled={busy} onChange={event => setDraft({ ...draft, rules: { ...draft.rules, blockInvites: event.target.checked } })} />{t('moduleConfig.moderation.blockInvites')}</label>
          <label><input type="checkbox" checked={draft.verification.enabled} disabled={busy} onChange={event => setDraft({ ...draft, verification: { ...draft.verification, enabled: event.target.checked } })} />{t('moduleConfig.moderation.verification')}</label>
          <label><input type="checkbox" checked={draft.reports.enabled} disabled={busy} onChange={event => setDraft({ ...draft, reports: { ...draft.reports, enabled: event.target.checked } })} />{t('moduleConfig.moderation.reports')}</label>
          <label><input type="checkbox" checked={draft.digest.enabled} disabled={busy} onChange={event => setDraft({ ...draft, digest: { ...draft.digest, enabled: event.target.checked } })} />{t('moduleConfig.moderation.digest')}</label>
          <label><input type="checkbox" checked={draft.cleanup.enabled} disabled={busy} onChange={event => setDraft({ ...draft, cleanup: { ...draft.cleanup, enabled: event.target.checked } })} />{t('moduleConfig.moderation.cleanup')}</label>
        </div>
        <div>
          <label htmlFor="mod-lang">{t('moduleConfig.moderation.language')}</label>
          <select id="mod-lang" value={draft.language ?? ''} disabled={busy} onChange={event => setDraft({ ...draft, language: (event.target.value || null) as Locale | null })}>
            <option value="">{t('common:languages.auto')}</option>
            {supportedLocales.map(loc => <option key={loc} value={loc}>{t(`common:languages.${loc}`)}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="mod-verify-timeout">{t('moduleConfig.moderation.verifyTimeout')}</label>
          <input id="mod-verify-timeout" type="number" min={30} max={240} value={draft.verification.timeoutSeconds} disabled={busy}
            onChange={event => setDraft({ ...draft, verification: { ...draft.verification, timeoutSeconds: Math.max(30, Math.min(240, Number(event.target.value) || 120)) } })} />
        </div>
        <div>
          <label htmlFor="mod-digest-time">{t('moduleConfig.moderation.digestTime')}</label>
          <input id="mod-digest-time" value={draft.digest.time} placeholder="23:00" disabled={busy}
            onChange={event => setDraft({ ...draft, digest: { ...draft.digest, time: event.target.value } })} />
        </div>
        <div>
          <label htmlFor="mod-digest-tz">{t('moduleConfig.moderation.digestTimeZone')}</label>
          <input id="mod-digest-tz" value={draft.digest.timeZone ?? ''} placeholder={snapshot.botTimeZone} disabled={busy}
            onChange={event => setDraft({ ...draft, digest: { ...draft.digest, timeZone: event.target.value.trim() || null } })} />
        </div>
        <div className="full">
          <label htmlFor="mod-keywords">{t('moduleConfig.moderation.keywords')}</label>
          <textarea id="mod-keywords" rows={3} value={keywordsText} disabled={busy} placeholder="广告, 代购" onChange={event => setKeywordsText(event.target.value)} />
        </div>
        <div>
          <label htmlFor="mod-blocked">{t('moduleConfig.moderation.blockedDomains')}</label>
          <input id="mod-blocked" value={blockedText} disabled={busy} placeholder="spam.example" onChange={event => setBlockedText(event.target.value)} />
        </div>
        <div>
          <label htmlFor="mod-allowed">{t('moduleConfig.moderation.allowedDomains')}</label>
          <input id="mod-allowed" value={allowedText} disabled={busy} placeholder="github.com" onChange={event => setAllowedText(event.target.value)} />
        </div>
        <div className="full">
          <label htmlFor="mod-exempt">{t('moduleConfig.moderation.exemptUsers')}</label>
          <input id="mod-exempt" value={exemptText} disabled={busy} placeholder="123456, 789012" onChange={event => setExemptText(event.target.value)} />
        </div>
      </div>
      <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
        <span className="help">{dirty ? t('state.unsaved') : ''}</span>
        <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
      </div>
    </form>}
  </section>;
}

function ShuoConfig({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<ShuoSettingsSnapshot>();
  const [draft, setDraft] = useState<ShuoSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState<Confirmation>();

  async function load() {
    setError(undefined);
    try {
      const value = await query<ShuoSettingsSnapshot>('/api/modules/shuo/config');
      setSnapshot(value); setDraft(structuredClone(value.saved));
    } catch (failure) { setError(errorCode(failure)); }
  }
  useEffect(() => { void load(); onDirty(false); }, [onDirty]);

  const dirty = Boolean(snapshot && draft && JSON.stringify(snapshot.saved) !== JSON.stringify(draft));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot || !draft || busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      const result = await action<ShuoSettingsSnapshot>('/api/modules/shuo/config', 'PUT', { revision: snapshot.revision, settings: draft });
      if (result.status === 'succeeded') {
        setSnapshot(result.data); setDraft(structuredClone(result.data.saved)); setSaved(true);
      } else if (result.status === 'pending_confirmation') {
        setPending(result.confirmation);
      }
    } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }

  async function confirmSave() {
    if (!pending || busy) return;
    setBusy(true); setError(undefined);
    try {
      const next = await query<ShuoSettingsSnapshot>('/api/confirm', 'POST', { token: pending.token });
      setSnapshot(next); setDraft(structuredClone(next.saved)); setSaved(true); setPending(undefined);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.code : errorCode(failure));
      setPending(undefined);
    } finally { setBusy(false); }
  }

  if (!snapshot || !draft) return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void load()}>{t('common:actions.retry')}</button></div>
    : <p className="loading" role="status">{t('state.loading')}</p>;

  return <form className="ai-panel" noValidate onSubmit={event => void save(event)}>
    <h2>{t('shuo.name')}</h2>
    <p className="help">{t('shuo.description')}</p>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <div className="ai-form-grid">
      <div className="ai-check-row full">
        <label><input type="checkbox" checked={draft.enabled} disabled={busy} onChange={event => { setDraft({ ...draft, enabled: event.target.checked }); setSaved(false); }} />{t('shuo.fields.enabled')}</label>
      </div>
      <div>
        <label htmlFor="shuo-repo">{t('shuo.fields.repository')}</label>
        <input id="shuo-repo" value={draft.repository} disabled={busy} placeholder="owner/repo" onChange={event => { setDraft({ ...draft, repository: event.target.value }); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="shuo-branch">{t('shuo.fields.branch')}</label>
        <input id="shuo-branch" value={draft.branch} disabled={busy} placeholder="main" onChange={event => { setDraft({ ...draft, branch: event.target.value }); setSaved(false); }} />
      </div>
      <div className="full">
        <label htmlFor="shuo-path">{t('shuo.fields.path')}</label>
        <input id="shuo-path" value={draft.path} disabled={busy} placeholder="shuoshuo.json" onChange={event => { setDraft({ ...draft, path: event.target.value }); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="shuo-author">{t('shuo.fields.author')}</label>
        <input id="shuo-author" value={draft.author} disabled={busy} onChange={event => { setDraft({ ...draft, author: event.target.value }); setSaved(false); }} />
      </div>
      <div>
        <label htmlFor="shuo-avatar">{t('shuo.fields.avatar')}</label>
        <input id="shuo-avatar" type="url" value={draft.avatar} disabled={busy} placeholder="https://example.com/avatar.png" onChange={event => { setDraft({ ...draft, avatar: event.target.value }); setSaved(false); }} />
      </div>
    </div>
    <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
      <span className="help">{dirty ? t('state.unsaved') : ''}</span>
      <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
    </div>
    {pending && <ConfirmDialog title={t('confirmation.settingsTitle')} danger busy={busy} onCancel={() => setPending(undefined)} onConfirm={() => void confirmSave()}><p>{t('confirmation.settingsHelp')}</p></ConfirmDialog>}
  </form>;
}

export function ModuleConfigPage({ moduleId, onDirty }: { moduleId: string; onDirty(dirty: boolean): void }) {
  switch (moduleId) {
    case 'alias': return <AliasConfig onDirty={onDirty} />;
    case 'rss': return <RssConfig onDirty={onDirty} />;
    case 'rate': return <RateConfig onDirty={onDirty} />;
    case 'weather': return <WeatherConfig onDirty={onDirty} />;
    case 'subconv': return <SubconvConfig onDirty={onDirty} />;
    case 'relay': return <RelayConfig onDirty={onDirty} />;
    case 'moderation': return <ModerationConfig onDirty={onDirty} />;
    case 'shuo': return <ShuoConfig onDirty={onDirty} />;
    default: return null;
  }
}
