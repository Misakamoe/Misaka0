import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Me } from '../../shared/schemas';
import { errorCodeSchema, supportedLocales } from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE } from '../../shared/time';
import { ApiError, clearSession, errorCode, establishSession, exchangeMiniApp, loginMethods, request } from './api';
import { AcademyCityBackdrop } from './AcademyCityBackdrop';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingSkeleton } from './LoadingSkeleton';
import { PageActions, ToolbarTarget } from './PageActions';
import { MiuixSelect } from './MiuixSelect';
import { GroupsPage, ModulesPage, SettingsPage, StatusPage } from './pages';
import { SubpageBackProvider, useSubpageBackController } from './Subpage';
import { getScrollTop, scrollToTop, telegram, useTelegramFullscreen, useTheme } from './platform';
import i18n from './i18n';
import type { AiTab } from './AiAdminPage';

const AiAdminPage = lazy(() => import('./AiAdminPage').then((module) => ({ default: module.AiAdminPage })));
const ModuleConfigPage = lazy(() => import('./ModuleConfigPage').then((module) => ({ default: module.ModuleConfigPage })));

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
type ViewTransition = 'fade' | 'next' | 'prev' | 'subpage';
type PendingDestination =
  | { kind: 'subpage-back' }
  | { kind: 'route'; page: Page; moduleId?: string; aiTab?: AiTab };
type Auth = { state: 'checking' } | { state: 'signedOut'; reason?: string } | { state: 'authenticated'; me: Me };
const pages: Page[] = ['status', 'groups', 'ai', 'modules', 'settings'];
const aiTabs: AiTab[] = ['models', 'tasks', 'memory', 'grants', 'limits', 'conversations', 'env', 'sandbox', 'skills', 'mcp', 'tools', 'other'];
function readRoute(): { page: Page; moduleId?: string; aiTab: AiTab } {
  const params = new URLSearchParams(window.location.search);
  const candidate = params.get('page') as Page | null;
  const page = candidate && pages.includes(candidate) ? candidate : 'status';
  const moduleId = params.get('module');
  const aiTabValue = params.get('aiTab') as AiTab | null;
  const aiTab = aiTabValue && aiTabs.includes(aiTabValue) ? aiTabValue : 'models';
  return page === 'modules' && moduleId && /^[a-z][a-z0-9_-]{0,31}$/.test(moduleId) ? { page, moduleId, aiTab } : { page, aiTab };
}
function writeRoute(page: Page, moduleId?: string, replace = false, aiTab?: AiTab) {
  const url = new URL(window.location.href);
  url.searchParams.delete('auth_error');
  if (page === 'status' && !moduleId) url.searchParams.delete('page');
  else url.searchParams.set('page', page);
  if (moduleId) url.searchParams.set('module', moduleId);
  else url.searchParams.delete('module');
  if (page === 'ai' && aiTab && aiTab !== 'models') url.searchParams.set('aiTab', aiTab);
  else url.searchParams.delete('aiTab');
  window.history[replace ? 'replaceState' : 'pushState']({ page, moduleId, aiTab }, '', `${url.pathname}${url.search}${url.hash}`);
}
const pageHeaders: Record<Page, string> = {
  status: 'MISAKA.NET // SECTOR-07 TELEMETRY',
  groups: 'MISAKA.NET // AUTHORIZED SECTORS',
  ai: 'MISAKA.NET // COGNITIVE NETWORK',
  modules: 'MISAKA.NET // MODULE MATRIX',
  settings: 'MISAKA.NET // TERMINAL CONFIG',
};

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
  const [page, setPage] = useState<Page>(() => readRoute().page);
  const [aiTab, setAiTab] = useState<AiTab>(() => readRoute().aiTab);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [moduleId, setModuleId] = useState<string | undefined>(() => readRoute().moduleId);
  const modulesScrollY = useRef(0);
  const [dirty, setDirty] = useState(false);
  const [destination, setDestination] = useState<PendingDestination>();
  const [transition, setTransition] = useState<ViewTransition>('fade');
  const [logout, setLogout] = useState(false);
  const [busy, setBusy] = useState(false);
  const subpageBack = useSubpageBackController();
  const tgFullscreen = useTelegramFullscreen();
  useTheme();

  useEffect(() => {
    const authError = errorCodeSchema.safeParse(new URL(window.location.href).searchParams.get('auth_error'));
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.delete('auth_error');
    window.history.replaceState(window.history.state, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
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
    const syncClosing = () => {
      try {
        if (dirty) telegram?.enableClosingConfirmation?.();
        else telegram?.disableClosingConfirmation?.();
      } catch {}
    };
    window.addEventListener('beforeunload', handler);
    syncClosing();
    telegram?.onEvent('viewportChanged', syncClosing);
    telegram?.onEvent('fullscreenChanged', syncClosing);
    return () => {
      window.removeEventListener('beforeunload', handler);
      telegram?.offEvent('viewportChanged', syncClosing);
      telegram?.offEvent('fullscreenChanged', syncClosing);
      try { telegram?.disableClosingConfirmation?.(); } catch {}
    };
  }, [dirty]);

  function openModule(id: string) {
    modulesScrollY.current = getScrollTop();
    setTransition('subpage');
    setModuleId(id);
    writeRoute('modules', id);
    scrollToTop(0, 'instant');
  }

  function navigate(next: Page, dir?: ViewTransition) {
    if (next === page && !moduleId) return;
    if (dirty) { setDestination({ kind: 'route', page: next, aiTab: next === 'ai' ? 'models' : undefined }); return; }
    const fromIdx = pages.indexOf(page);
    const toIdx = pages.indexOf(next);
    setTransition(dir ?? (moduleId ? 'prev' : toIdx > fromIdx ? 'next' : toIdx < fromIdx ? 'prev' : 'fade'));
    setPage(next); setModuleId(undefined);
    if (next === 'ai') setAiTab('models');
    writeRoute(next, undefined, false, next === 'ai' ? 'models' : undefined);
  }

  function handleBack() {
    if (subpageBack.hasHandler) {
      if (subpageBack.disabled) return;
      if (dirty) {
        setDestination({ kind: 'subpage-back' });
        return;
      }
      subpageBack.triggerBack();
      return;
    }
    const next: Page = moduleId ? 'modules' : 'status';
    if (dirty) {
      setDestination({ kind: 'route', page: next });
      return;
    }
    setTransition('prev');
    setPage(next); setModuleId(undefined); setAiTab('models');
    writeRoute(next);
  }

  useEffect(() => {
    function onPopState() {
      const route = readRoute();
      if (dirty) {
        setDestination({ kind: 'route', ...route });
        writeRoute(page, moduleId, true, aiTab);
        return;
      }
      setTransition('prev');
      setPage(route.page);
      setModuleId(route.moduleId);
      setAiTab(route.aiTab);
    }
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [dirty, page, moduleId, aiTab]);
  useEffect(() => {
    scrollToTop(0, 'instant');
    if (page !== 'modules') modulesScrollY.current = 0;
  }, [page]);

  const swipeRef = useRef<{ x: number; y: number; at: number; blocked: boolean }>({ x: 0, y: 0, at: 0, blocked: true });
  const backRef = useRef(handleBack);
  backRef.current = handleBack;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    if (auth.state !== 'authenticated') return;
    function hasHorizontalScroll(target: EventTarget | null): boolean {
      let node = target instanceof Element ? target : null;
      while (node && node !== document.body) {
        if (node.matches('input, textarea, select, pre, dialog, .miuix-select-menu, .miuix-dt-popover, [contenteditable="true"]')) return true;
        if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 4) {
          const ox = window.getComputedStyle(node).overflowX;
          if (ox === 'auto' || ox === 'scroll') return true;
        }
        node = node.parentElement;
      }
      return false;
    }
    function onTouchStart(event: TouchEvent) {
      if (event.touches.length !== 1 || document.querySelector('dialog[open], .miuix-select-menu, .miuix-dt-popover')) {
        swipeRef.current.blocked = true;
        return;
      }
      const touch = event.touches[0]!;
      swipeRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        at: Date.now(),
        blocked: hasHorizontalScroll(event.target),
      };
    }
    function onTouchEnd(event: TouchEvent) {
      const start = swipeRef.current;
      swipeRef.current.blocked = true;
      if (start.blocked || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0]!;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const dt = Date.now() - start.at;
      if (dt > 650 || Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
      const inSubpage = subpageBack.hasHandler || (page === 'modules' && Boolean(moduleId));
      if (inSubpage) {
        if (dx > 0) backRef.current();
        return;
      }
      const idx = pages.indexOf(page);
      if (dx < 0 && idx < pages.length - 1) navigateRef.current(pages[idx + 1]!, 'next');
      else if (dx > 0 && idx > 0) navigateRef.current(pages[idx - 1]!, 'prev');
    }
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
    };
  }, [auth.state, page, moduleId, subpageBack.hasHandler]);

  useEffect(() => {
    if (!telegram) return;
    const back = () => { backRef.current(); };
    if (auth.state === 'authenticated' && (page !== 'status' || moduleId || subpageBack.hasHandler)) telegram.BackButton.show();
    else telegram.BackButton.hide();
    telegram.BackButton.onClick(back);
    return () => telegram?.BackButton.offClick(back);
  }, [auth.state, page, moduleId, subpageBack.hasHandler]);

  if (auth.state !== 'authenticated') return <><AcademyCityBackdrop /><div className="login-layout"><header className="login-header"><span className="brand"><BrandMark />{t('common:appName')}</span></header>
    <main className="login-main"><p className="eyebrow">{t(telegram ? 'auth.miniapp' : 'auth.browser')}</p><h1>{t('auth.title')}</h1><p className="login-description">{t('auth.description')}</p>
      {auth.state === 'checking' ? <p role="status">{t('auth.checking')}</p> : <>
        {auth.reason && <p className="notice" role="alert">{t(['expired', 'loggedOut', 'logoutFailed'].includes(auth.reason) ? `auth.${auth.reason}` : `common:errors.${auth.reason}`)}</p>}
        {telegram ? <p>{t('auth.reopen')}</p> : methods?.oidc ? <a className="button primary" href="/auth/login">{t('auth.login')}<span aria-hidden="true">&#8599;</span></a>
          : methods ? <p>{t('auth.openTelegram')}</p> : methodsError ? <p className="notice" role="alert">{t(`common:errors.${methodsError}`)}</p> : <p role="status">{t('auth.checking')}</p>}
      </>}
      <div className="login-language"><label htmlFor="login-language">{t('preferences.language')}</label><MiuixSelect id="login-language" value={i18n.resolvedLanguage ?? 'zh-CN'} options={supportedLocales.map((locale) => ({ value: locale, label: t(`common:languages.${locale}`) }))} onChange={(next) => { void i18n.changeLanguage(next); }} /></div>
    </main><footer className="login-footer">{t('tagline')}</footer></div></>;

  return <><AcademyCityBackdrop /><div className="app-shell">
    <a className="skip-link" href="#main">{t('nav.skip')}</a>
    <header className="topbar">
      <div className="topbar-left"><BrandMark /><h1>{t(`nav.${page}`)}</h1></div>
      {!tgFullscreen && <div className="topbar-right">
        <div className="page-actions" ref={setToolbar} />
        {!telegram && <button type="button" className="logout-button" title={t('common:actions.logout')} aria-label={t('common:actions.logout')} onClick={() => setLogout(true)}>
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 3H4v14h5M8 10h9m-3.5-3.5L17 10l-3.5 3.5" /></svg>
          <span>{t('common:actions.logout')}</span>
        </button>}
      </div>}
    </header>
    <aside className="sidebar"><div className="brand"><BrandMark />{t('common:appName')}</div><p className="sidebar-caption">{t('tagline')}</p>
      <nav aria-label={t('nav.label')}>{pages.map((item) => <button key={item} aria-current={page === item ? 'page' : undefined} onClick={() => navigate(item)}><NavIcon page={item} /><span>{t(`nav.${item}`)}</span></button>)}</nav>
      <div className="sidebar-bottom"><span className="help">{t(telegram ? 'auth.miniapp' : 'auth.browser')}</span><span className="mono">{auth.me.user.id}</span></div>
    </aside>
    <SubpageBackProvider value={subpageBack.value}>
    <ToolbarTarget value={toolbar}><main id="main" className="main-content" tabIndex={-1}>
      <div className="term-eyebrow-row">
        <div className="term-eyebrow mono" aria-hidden="true">{pageHeaders[page]}</div>
        {tgFullscreen && <div className="page-actions page-actions-inline" ref={setToolbar} />}
      </div>
      <div key={`${page}:${moduleId ?? ''}`} className={`view-stage view-stage-${transition}`}>
      {page === 'status' && <StatusPage timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} />}
      {page === 'groups' && <GroupsPage onDirty={setDirty} timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} />}
      {page === 'settings' && <SettingsPage onDirty={setDirty} timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} onSaved={(preference) => { setAuth({ state: 'authenticated', me: { ...auth.me, ...preference } }); void i18n.changeLanguage(preference.resolvedLanguage); }} />}
      {page === 'ai' && <Suspense fallback={<LoadingSkeleton />}><AiAdminPage initialTab={aiTab} onTabChange={next => { setAiTab(next); writeRoute('ai', undefined, false, next); }} onDirty={setDirty} clearSensitive={logout || destination !== undefined} timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} currentUser={auth.me.user} /></Suspense>}
      {page === 'modules' && (moduleId ? (
        <Suspense fallback={<LoadingSkeleton />}><ModuleConfigPage moduleId={moduleId} onDirty={setDirty} timeZone={auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE} /></Suspense>
      ) : <ModulesPage configure={openModule} restoreScrollY={modulesScrollY.current} onScrollRestored={() => { modulesScrollY.current = 0; }} />)}
      </div>
      {!telegram && (subpageBack.hasHandler || (page === 'modules' && Boolean(moduleId))) && <PageActions>
        <button
          type="button"
          className="fab-btn"
          disabled={subpageBack.hasHandler && subpageBack.disabled}
          title={t(subpageBack.hasHandler ? 'common:actions.back' : 'modules.back')}
          aria-label={t(subpageBack.hasHandler ? 'common:actions.back' : 'modules.back')}
          onClick={handleBack}
        >
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15.5 10h-11M9 5.5L4.5 10 9 14.5" /></svg>
        </button>
      </PageActions>}
    </main></ToolbarTarget>
    </SubpageBackProvider>
    {destination && <ConfirmDialog title={t('state.leaveTitle')} confirm={t('state.discard')} onCancel={() => setDestination(undefined)} onConfirm={() => {
      const target = destination;
      setDestination(undefined);
      setDirty(false);
      if (target.kind === 'subpage-back') {
        subpageBack.triggerBack();
        return;
      }
      const nextAiTab = target.page === 'ai' ? (target.aiTab ?? 'models') : 'models';
      setTransition('prev');
      setPage(target.page); setModuleId(target.moduleId); setAiTab(nextAiTab);
      writeRoute(target.page, target.moduleId, false, target.page === 'ai' ? nextAiTab : undefined);
    }}><p>{t('state.leaveHelp')}</p></ConfirmDialog>}
    {logout && <ConfirmDialog title={t('auth.logoutTitle')} confirm={t('common:actions.logout')} busy={busy} onCancel={() => setLogout(false)} onConfirm={() => {
      if (busy) return; setBusy(true);
      void request('/auth/logout', 'POST', {}).then(() => 'loggedOut', () => 'logoutFailed').then((reason) => {
        clearSession(); setDirty(false); setLogout(false); setBusy(false); setModuleId(undefined); setPage('status'); setAuth({ state: 'signedOut', reason });
      });
    }}><p>{t('auth.logoutHelp')}</p>{dirty && <p className="error-text">{t('state.leaveHelp')}</p>}</ConfirmDialog>}
  </div></>;
}
