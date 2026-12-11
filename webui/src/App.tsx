import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Me } from '../../shared/schemas';
import { errorCodeSchema, supportedLocales } from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE } from '../../shared/time';
import { ApiError, clearSession, errorCode, establishSession, exchangeMiniApp, loginMethods, request } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { MiuixSelect } from './MiuixSelect';
import { GroupsPage, ModulesPage, PreferencesPage, SettingsPage, StatusPage } from './pages';
import { telegram, useTheme, type Theme } from './platform';
import i18n from './i18n';

const AiAdminPage = lazy(() => import('./AiAdminPage').then((module) => ({ default: module.AiAdminPage })));
const ModuleConfigPage = lazy(() => import('./ModuleConfigPage').then((module) => ({ default: module.ModuleConfigPage })));
const nativeModuleConfigs = new Set(['alias', 'rss', 'rate', 'weather', 'subconv', 'relay', 'moderation', 'shuo', 'remind']);

function BrandMark() {
  return <span className="brand-mark" aria-hidden="true">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
      <rect x="2.5" y="6.5" width="19" height="11" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <rect x="5.5" y="9.5" width="13" height="2" rx="1" fill="currentColor" />
      <rect x="5.5" y="13" width="13" height="2" rx="1" fill="currentColor" opacity=".8" />
    </svg>
  </span>;
}

function NavIcon({ page }: { page: Page }) {
  const props = { className: 'nav-icon', viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true as const };
  switch (page) {
    case 'status': return <svg {...props}><path d="M3 10.5h3l2-5 3.2 9 2.3-4H17" /></svg>;
    case 'groups': return <svg {...props}><circle cx="7.5" cy="7" r="2.6" /><path d="M3 15.5c.5-2.4 2.4-3.7 4.5-3.7s4 1.3 4.5 3.7" /><circle cx="14" cy="7.5" r="2" /><path d="M13.5 11.8c1.7.2 3 1.4 3.5 3.7" /></svg>;
    case 'settings': return <svg {...props}><circle cx="10" cy="10" r="2.6" /><path d="M10 3v1.8M10 15.2V17M3 10h1.8M15.2 10H17M5 5l1.3 1.3M13.7 13.7L15 15M15 5l-1.3 1.3M6.3 13.7L5 15" /></svg>;
    case 'ai': return <svg {...props}><path d="M10 2.8l1.6 4.4 4.4 1.6-4.4 1.6L10 14.8l-1.6-4.4L4 8.8l4.4-1.6L10 2.8z" /><path d="M15.5 14l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" /></svg>;
    case 'modules': return <svg {...props}><rect x="3" y="3" width="5.5" height="5.5" rx="1.2" /><rect x="11.5" y="3" width="5.5" height="5.5" rx="1.2" /><rect x="3" y="11.5" width="5.5" height="5.5" rx="1.2" /><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1.2" /></svg>;
  }
}

type Page = 'status' | 'groups' | 'ai' | 'modules' | 'settings';
type Auth = { state: 'checking' } | { state: 'signedOut'; reason?: string } | { state: 'authenticated'; me: Me };
const pages: Page[] = ['status', 'groups', 'ai', 'modules', 'settings'];

// One credential exchange per document. A failed/expired Mini App must be reopened, not replayed.
let bootstrap: Promise<Me> | undefined;
let miniAppAttempted = false;
function authenticate() {
  bootstrap ??= (async () => {
    telegram?.ready(); telegram?.expand();
    if (telegram) {
      if (miniAppAttempted) throw new ApiError('AUTH_EXPIRED');
      miniAppAttempted = true;
      await exchangeMiniApp(telegram.initData);
    }
    const me = await request<Me>('/api/me');
    establishSession(me);
    return me;
  })().finally(() => { bootstrap = undefined; });
  return bootstrap;
}

export function App() {
  const { t } = useTranslation();
  const [auth, setAuth] = useState<Auth>({ state: 'checking' });
  const [methods, setMethods] = useState<Awaited<ReturnType<typeof loginMethods>>>();
  const [methodsError, setMethodsError] = useState<string>();
  const [page, setPage] = useState<Page>('status');
  const [moduleId, setModuleId] = useState<string>();
  const modulesScrollY = useRef(0);
  const [dirty, setDirty] = useState(false);
  const [destination, setDestination] = useState<Page>();
  const [logout, setLogout] = useState(false);
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useTheme();

  useEffect(() => {
    const authError = errorCodeSchema.safeParse(new URL(window.location.href).searchParams.get('auth_error'));
    if (window.location.search) window.history.replaceState(null, '', window.location.pathname);
    void authenticate().then((me) => { setAuth({ state: 'authenticated', me }); void i18n.changeLanguage(me.resolvedLanguage); })
      .catch((error: unknown) => { clearSession(); setAuth({ state: 'signedOut', reason: authError.success ? authError.data : errorCode(error) === 'UNAUTHORIZED' ? undefined : errorCode(error) }); });
    function expire() {
      clearSession(); setAuth((current) => current.state === 'authenticated' ? { state: 'signedOut', reason: 'expired' } : current);
      setDirty(false); setLogout(false); setDestination(undefined); setModuleId(undefined); setPage('status');
    }
    window.addEventListener('misaka:expired', expire);
    return () => window.removeEventListener('misaka:expired', expire);
  }, [i18n]);

  useEffect(() => {
    if (auth.state !== 'signedOut' || telegram) return;
    let active = true;
    void loginMethods().then(value => { if (active) { setMethods(value); setMethodsError(undefined); } })
      .catch((error: unknown) => { if (active) { setMethods(undefined); setMethodsError(errorCode(error)); } });
    return () => { active = false; };
  }, [auth.state]);

  useEffect(() => {
    document.documentElement.lang = i18n.resolvedLanguage ?? 'zh-CN';
    document.title = `${t('common:appName')} / ${t(auth.state === 'authenticated' ? `nav.${page}` : 'auth.login')}`;
  }, [i18n.resolvedLanguage, t, auth.state, page]);

  useEffect(() => {
    if (auth.state !== 'authenticated') return;
    const timeout = window.setTimeout(() => { clearSession(); window.dispatchEvent(new Event('misaka:expired')); }, Math.max(0, new Date(auth.me.expiresAt).getTime() - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [auth]);

  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  function openModule(id: string) {
    modulesScrollY.current = window.scrollY;
    setModuleId(id);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  useEffect(() => {
    if (page === 'modules' && !moduleId && modulesScrollY.current > 0) {
      const target = modulesScrollY.current;
      requestAnimationFrame(() => window.scrollTo({ top: target, behavior: 'instant' }));
    }
  }, [page, moduleId]);

  function navigate(next: Page) {
    if (next === page && !moduleId) return;
    if (dirty) { setDestination(next); return; }
    setPage(next); setModuleId(undefined);
  }
  useEffect(() => {
    if (!telegram) return;
    const back = () => {
      if (dirty) setDestination(moduleId ? 'modules' : 'status');
      else { setPage(moduleId ? 'modules' : 'status'); setModuleId(undefined); }
    };
    if (auth.state === 'authenticated' && (page !== 'status' || moduleId)) telegram.BackButton.show();
    else telegram.BackButton.hide();
    telegram.BackButton.onClick(back);
    return () => telegram?.BackButton.offClick(back);
  }, [auth.state, page, moduleId, dirty]);

  const themeControl = <div className="theme-control"><span>{t('theme.label')}</span><MiuixSelect compact ariaLabel={t('theme.label')} value={theme} options={(['auto', 'light', 'dark'] as const).map((value) => ({ value, label: t(`theme.${value}`) }))} onChange={(next) => setTheme(next as Theme)} /></div>;
  if (auth.state !== 'authenticated') return <div className="login-layout"><header className="login-header"><span className="brand"><BrandMark />{t('common:appName')}</span>{themeControl}</header>
    <main className="login-main"><p className="eyebrow">{t(telegram ? 'auth.miniapp' : 'auth.browser')}</p><h1>{t('auth.title')}</h1><p className="login-description">{t('auth.description')}</p>
      {auth.state === 'checking' ? <p role="status">{t('auth.checking')}</p> : <>
        {auth.reason && <p className="notice" role="alert">{t(['expired', 'loggedOut', 'logoutFailed'].includes(auth.reason) ? `auth.${auth.reason}` : `common:errors.${auth.reason}`)}</p>}
        {telegram ? <p>{t('auth.reopen')}</p> : methods?.oidc ? <a className="button primary" href="/auth/login">{t('auth.login')}<span aria-hidden="true">&#8599;</span></a>
          : methods ? <p>{t('auth.openTelegram')}</p> : methodsError ? <p className="notice" role="alert">{t(`common:errors.${methodsError}`)}</p> : <p role="status">{t('auth.checking')}</p>}
      </>}
      <div className="login-language"><label htmlFor="login-language">{t('preferences.language')}</label><MiuixSelect id="login-language" value={i18n.resolvedLanguage ?? 'zh-CN'} options={supportedLocales.map((locale) => ({ value: locale, label: t(`common:languages.${locale}`) }))} onChange={(next) => { void i18n.changeLanguage(next); }} /></div>
    </main><footer className="login-footer">{t('tagline')}</footer></div>;

  return <div className="app-shell">
    <a className="skip-link" href="#main">{t('nav.skip')}</a>
    <header className="topbar">
      <div className="topbar-left">
        <span className="brand topbar-brand"><BrandMark />{t('common:appName')}</span>
        <div className="user-chip"><span className="user-chip-dot" aria-hidden="true" /><span className="user-name">{auth.me.user.name}</span></div>
      </div>
      <div className="topbar-actions">{themeControl}<button onClick={() => setLogout(true)}>{t('common:actions.logout')}</button></div>
    </header>
    <aside className="sidebar"><div className="brand"><BrandMark />{t('common:appName')}</div><p className="sidebar-caption">{t('tagline')}</p>
      <nav aria-label={t('nav.label')}>{pages.map((item) => <button key={item} aria-current={page === item ? 'page' : undefined} onClick={() => navigate(item)}><NavIcon page={item} /><span>{t(`nav.${item}`)}</span></button>)}</nav>
      <div className="sidebar-bottom"><span className="help">{t(telegram ? 'auth.miniapp' : 'auth.browser')}</span><span className="mono">{auth.me.user.id}</span></div>
    </aside>
    <main id="main" className="main-content" tabIndex={-1}>
      {page === 'status' && <StatusPage timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} />}
      {page === 'groups' && <GroupsPage onDirty={setDirty} timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} />}
      {page === 'settings' && <div className="settings-stack">
        <section aria-labelledby="pref-section-title">
          <h2 id="pref-section-title">{t('preferences.title')}</h2>
          <p className="help" style={{ marginBottom: 12 }}>{t('preferences.description')}</p>
          <PreferencesPage onDirty={setDirty} onSaved={(preference) => { setAuth({ state: 'authenticated', me: { ...auth.me, ...preference } }); void i18n.changeLanguage(preference.resolvedLanguage); }} />
        </section>
        <section aria-labelledby="core-section-title">
          <h2 id="core-section-title">{t('settings.title')}</h2>
          <p className="help" style={{ marginBottom: 12 }}>{t('settings.description')}</p>
          <SettingsPage onDirty={setDirty} />
        </section>
      </div>}
      {page === 'ai' && <Suspense fallback={<p role="status">{t('state.loading')}</p>}><AiAdminPage onDirty={setDirty} clearSensitive={logout || destination !== undefined} /></Suspense>}
      {page === 'modules' && (moduleId ? <>
        {nativeModuleConfigs.has(moduleId)
          ? <Suspense fallback={<p role="status">{t('state.loading')}</p>}><ModuleConfigPage moduleId={moduleId} onDirty={setDirty} /></Suspense>
          : <SettingsPage moduleId={moduleId} onDirty={setDirty} />}
        <div className="fab-stack">
          <button type="button" className="fab-btn" title={t('modules.back')} aria-label={t('modules.back')} onClick={() => navigate('modules')}>
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15.5 10h-11M9 5.5L4.5 10 9 14.5" /></svg>
          </button>
        </div>
      </> : <ModulesPage configure={openModule} />)}
    </main>
    {destination && <ConfirmDialog title={t('state.leaveTitle')} confirm={t('state.discard')} onCancel={() => setDestination(undefined)} onConfirm={() => { setDirty(false); setPage(destination); setModuleId(undefined); setDestination(undefined); }}><p>{t('state.leaveHelp')}</p></ConfirmDialog>}
    {logout && <ConfirmDialog title={t('auth.logoutTitle')} confirm={t('common:actions.logout')} busy={busy} onCancel={() => setLogout(false)} onConfirm={() => {
      if (busy) return; setBusy(true);
      void request('/auth/logout', 'POST', {}).then(() => 'loggedOut', () => 'logoutFailed').then((reason) => {
        clearSession(); setDirty(false); setLogout(false); setBusy(false); setModuleId(undefined); setPage('status'); setAuth({ state: 'signedOut', reason });
      });
    }}><p>{t('auth.logoutHelp')}</p>{dirty && <p className="error-text">{t('state.leaveHelp')}</p>}</ConfirmDialog>}
  </div>;
}
