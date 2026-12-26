import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { SubpageBackProvider, SubpageStack, useSubpageBackController } from './Subpage';
import { getScrollTop, scrollToTop, telegram, triggerOverlayBack, useHasOverlayBack, useTelegramFullscreen, useTheme } from './platform';
import i18n, { setLocale } from './i18n';
import type { AiTab } from './AiAdminPage';
import type { GuestAiTab } from './GuestPages';

const AiAdminPage = lazy(() => import('./AiAdminPage').then((module) => ({ default: module.AiAdminPage })));
const ModuleConfigPage = lazy(() => import('./ModuleConfigPage').then((module) => ({ default: module.ModuleConfigPage })));
const GuestAiPage = lazy(() => import('./GuestPages').then((module) => ({ default: module.GuestAiPage })));
const GuestSettingsPage = lazy(() => import('./GuestPages').then((module) => ({ default: module.GuestSettingsPage })));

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
type PendingDestination =
  | { kind: 'subpage-back' }
  | { kind: 'route'; page: Page; moduleId?: string; aiTab?: AiTab };
type Auth = { state: 'checking' } | { state: 'signedOut'; reason?: string } | { state: 'authenticated'; me: Me };
const adminPages: Page[] = ['status', 'groups', 'ai', 'modules', 'settings'];
const guestPages: Page[] = ['ai', 'modules', 'settings'];
const pages: Page[] = adminPages;
const guestModuleIds = new Set(['rss', 'remind', 'weather', 'subconv', 'moderation']);
const aiTabs: AiTab[] = ['models', 'tasks', 'memory', 'grants', 'limits', 'conversations', 'env', 'sandbox', 'skills', 'mcp', 'tools', 'other'];
const guestAiTabs: readonly GuestAiTab[] = ['conversations', 'memory', 'tasks'];
function defaultPageFor(me: Me): Page {
  if (me.role === 'admin') return 'status';
  return me.capabilities.ai ? 'ai' : 'modules';
}
function pagesFor(me: Me): Page[] {
  return me.role === 'admin' ? adminPages : guestPages;
}
function normalizeRouteFor(me: Me, route: { page: Page; moduleId?: string; aiTab: AiTab }): { page: Page; moduleId?: string; aiTab: AiTab } {
  const allowed = pagesFor(me);
  const page = allowed.includes(route.page) ? route.page : defaultPageFor(me);
  const moduleId = page === 'modules' && route.moduleId && (me.role === 'admin' || guestModuleIds.has(route.moduleId))
    ? route.moduleId
    : undefined;
  const aiTab: AiTab = me.role === 'admin'
    ? route.aiTab
    : (guestAiTabs.includes(route.aiTab as GuestAiTab) ? route.aiTab : 'conversations');
  return { page, moduleId, aiTab };
}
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

function useMobilePager(): boolean {
  const [mobile, setMobile] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia('(max-width: 800px)').matches
  ));
  useEffect(() => {
    const query = window.matchMedia('(max-width: 800px)');
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return mobile;
}

function initialMountedPages(current: Page, activePages: Page[] = pages): ReadonlySet<Page> {
  const idx = activePages.indexOf(current);
  const next = new Set<Page>([current]);
  if (idx > 0) next.add(activePages[idx - 1]!);
  if (idx >= 0 && idx < activePages.length - 1) next.add(activePages[idx + 1]!);
  return next;
}

export function App() {
  const { t } = useTranslation();
  const [auth, setAuth] = useState<Auth>({ state: 'checking' });
  const [methods, setMethods] = useState<Awaited<ReturnType<typeof loginMethods>>>();
  const [methodsError, setMethodsError] = useState<string>();
  const [page, setPage] = useState<Page>(() => readRoute().page);
  const [aiTab, setAiTab] = useState<AiTab>(() => readRoute().aiTab);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [paneToolbars, setPaneToolbars] = useState<Partial<Record<Page, HTMLDivElement | null>>>({});
  const [moduleId, setModuleId] = useState<string | undefined>(() => readRoute().moduleId);
  const modulesScrollY = useRef(0);
  const [dirtyMap, setDirtyMap] = useState<Partial<Record<Page, boolean>>>({});
  const [mountedPages, setMountedPages] = useState<ReadonlySet<Page>>(() => initialMountedPages(readRoute().page));
  const [destination, setDestination] = useState<PendingDestination>();
  const [logout, setLogout] = useState(false);
  const [busy, setBusy] = useState(false);
  const subpageBack = useSubpageBackController();
  const hasOverlay = useHasOverlayBack();
  const tgFullscreen = useTelegramFullscreen();
  const mobilePager = useMobilePager();
  const pagerRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<Page>(page);
  pageRef.current = page;
  const isAdmin = auth.state === 'authenticated' ? auth.me.role === 'admin' : true;
  const activePages = useMemo(
    () => (auth.state === 'authenticated' ? pagesFor(auth.me) : adminPages),
    [auth],
  );
  const activePagesRef = useRef<Page[]>(activePages);
  activePagesRef.current = activePages;
  const dirty = Boolean(dirtyMap[page]);
  const inSubpage = subpageBack.hasHandler || (page === 'modules' && Boolean(moduleId));
  const pagerLocked = dirty || inSubpage;
  useTheme();

  const dirtySetters = useMemo(() => {
    const make = (target: Page) => (value: boolean) => {
      setDirtyMap(current => (Boolean(current[target]) === value ? current : { ...current, [target]: value }));
    };
    return {
      status: make('status'),
      groups: make('groups'),
      ai: make('ai'),
      modules: make('modules'),
      settings: make('settings'),
    };
  }, []);

  const clearAllDirty = useCallback(() => {
    setDirtyMap({});
  }, []);

  const paneToolbarRefs = useMemo(() => {
    const make = (target: Page) => (element: HTMLDivElement | null) => {
      setPaneToolbars(current => (current[target] === element ? current : { ...current, [target]: element }));
    };
    return {
      status: make('status'),
      groups: make('groups'),
      ai: make('ai'),
      modules: make('modules'),
      settings: make('settings'),
    };
  }, []);

  const scrollPagerTo = useCallback((target: Page) => {
    const el = pagerRef.current;
    if (!el) return;
    const idx = activePagesRef.current.indexOf(target);
    if (idx < 0) return;
    const left = idx * el.clientWidth;
    if (Math.abs(el.scrollLeft - left) < 2) return;
    el.scrollLeft = left;
  }, []);

  useEffect(() => {
    setMountedPages(current => {
      const idx = activePages.indexOf(page);
      const needed: Page[] = [page];
      if (idx > 0) needed.push(activePages[idx - 1]!);
      if (idx >= 0 && idx < activePages.length - 1) needed.push(activePages[idx + 1]!);
      if (needed.every(item => current.has(item))) return current;
      const next = new Set(current);
      for (const item of needed) next.add(item);
      return next;
    });
  }, [page, activePages]);

  useEffect(() => {
    if (!mobilePager || auth.state !== 'authenticated') return;
    const align = () => scrollPagerTo(pageRef.current);
    align();
    window.addEventListener('resize', align);
    return () => window.removeEventListener('resize', align);
  }, [mobilePager, auth.state, scrollPagerTo]);

  useEffect(() => {
    if (auth.state !== 'authenticated') return;
    const timer = window.setTimeout(() => {
      if (auth.me.role === 'admin') void import('./AiAdminPage').catch(() => undefined);
      else void import('./GuestPages').catch(() => undefined);
      void import('./ModuleConfigPage').catch(() => undefined);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [auth]);

  useEffect(() => {
    const authError = errorCodeSchema.safeParse(new URL(window.location.href).searchParams.get('auth_error'));
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.delete('auth_error');
    window.history.replaceState(window.history.state, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
    void authenticate().then((me) => {
      const normalized = normalizeRouteFor(me, readRoute());
      setPage(normalized.page);
      setModuleId(normalized.moduleId);
      setAiTab(normalized.aiTab);
      setMountedPages(initialMountedPages(normalized.page, pagesFor(me)));
      writeRoute(normalized.page, normalized.moduleId, true, normalized.page === 'ai' ? normalized.aiTab : undefined);
      setAuth({ state: 'authenticated', me });
      void setLocale(me.resolvedLanguage);
    })
      .catch((error: unknown) => { clearSession(); setAuth({ state: 'signedOut', reason: authError.success ? authError.data : errorCode(error) === 'UNAUTHORIZED' ? undefined : errorCode(error) }); });
    function expire() {
      clearSession(); setAuth((current) => current.state === 'authenticated' ? { state: 'signedOut', reason: 'expired' } : current);
      clearAllDirty(); setLogout(false); setDestination(undefined); setModuleId(undefined); setPage('status');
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

  const openModule = useCallback((id: string) => {
    modulesScrollY.current = getScrollTop();
    setModuleId(id);
    writeRoute('modules', id);
    scrollToTop(0, 'instant');
  }, []);

  const handleAiTabChange = useCallback((next: AiTab) => {
    setAiTab(next);
    writeRoute('ai', undefined, false, next);
  }, []);

  const handleLanguageSaved = useCallback((preference: Pick<Me, 'language' | 'resolvedLanguage'>) => {
    setAuth(current => current.state === 'authenticated'
      ? { state: 'authenticated', me: { ...current.me, ...preference } }
      : current);
    void setLocale(preference.resolvedLanguage);
  }, []);

  const handleScrollRestored = useCallback(() => {
    modulesScrollY.current = 0;
  }, []);

  function navigate(next: Page) {
    if (next === page && !moduleId) return;
    const defaultAiTab: AiTab = isAdmin ? 'models' : 'conversations';
    if (dirty) { setDestination({ kind: 'route', page: next, aiTab: next === 'ai' ? defaultAiTab : undefined }); return; }
    setPage(next); setModuleId(undefined);
    if (next === 'ai') setAiTab(defaultAiTab);
    writeRoute(next, undefined, false, next === 'ai' ? defaultAiTab : undefined);
    if (mobilePager) window.requestAnimationFrame(() => scrollPagerTo(next));
  }

  function handleBack() {
    if (triggerOverlayBack()) return;
    if (subpageBack.hasHandler) {
      if (subpageBack.disabled) return;
      if (dirty) {
        setDestination({ kind: 'subpage-back' });
        return;
      }
      subpageBack.triggerBack();
      return;
    }
    const homePage: Page = auth.state === 'authenticated' ? defaultPageFor(auth.me) : 'status';
    const next: Page = moduleId ? 'modules' : homePage;
    if (dirty) {
      setDestination({ kind: 'route', page: next });
      return;
    }
    setPage(next); setModuleId(undefined); setAiTab(isAdmin ? 'models' : 'conversations');
    writeRoute(next);
    if (mobilePager && next !== page) window.requestAnimationFrame(() => scrollPagerTo(next));
  }

  useEffect(() => {
    function onPopState() {
      if (triggerOverlayBack()) {
        writeRoute(page, moduleId, true, aiTab);
        return;
      }
      const rawRoute = readRoute();
      const route = auth.state === 'authenticated' ? normalizeRouteFor(auth.me, rawRoute) : rawRoute;
      if (dirty) {
        setDestination({ kind: 'route', ...route });
        writeRoute(page, moduleId, true, aiTab);
        return;
      }
      setPage(route.page);
      setModuleId(route.moduleId);
      setAiTab(route.aiTab);
      if (mobilePager) scrollPagerTo(route.page);
    }
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [auth, dirty, page, moduleId, aiTab, mobilePager, scrollPagerTo]);
  useEffect(() => {
    if (moduleId) scrollToTop(0, 'instant');
  }, [moduleId]);

  useEffect(() => {
    if (!mobilePager) scrollToTop(0, 'instant');
    if (page !== 'modules') modulesScrollY.current = 0;
  }, [page, mobilePager]);

  const backRef = useRef(handleBack);
  backRef.current = handleBack;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    if (auth.state !== 'authenticated') return;
    function onSwipe(event: Event) {
      const direction = (event as CustomEvent<'left' | 'right'>).detail;
      if (inSubpage) {
        if (direction === 'right') backRef.current();
        return;
      }
      if (mobilePager) return;
      const idx = activePages.indexOf(page);
      if (direction === 'left' && idx >= 0 && idx < activePages.length - 1) navigateRef.current(activePages[idx + 1]!);
      else if (direction === 'right' && idx > 0) navigateRef.current(activePages[idx - 1]!);
    }
    function onPagerTarget(event: Event) {
      const idx = (event as CustomEvent<number>).detail;
      const nextPage = activePages[idx];
      if (nextPage && nextPage !== pageRef.current) {
        setPage(nextPage);
        writeRoute(nextPage, undefined, true, nextPage === 'ai' ? aiTab : undefined);
      }
    }
    window.addEventListener('misaka:swipe', onSwipe);
    window.addEventListener('misaka:pager-target', onPagerTarget);
    return () => {
      window.removeEventListener('misaka:swipe', onSwipe);
      window.removeEventListener('misaka:pager-target', onPagerTarget);
    };
  }, [auth.state, activePages, page, aiTab, inSubpage, mobilePager]);

  useEffect(() => {
    if (!telegram) return;
    const back = () => { backRef.current(); };
    const homePage: Page = auth.state === 'authenticated' ? defaultPageFor(auth.me) : 'status';
    if (auth.state === 'authenticated' && (hasOverlay || page !== homePage || moduleId || subpageBack.hasHandler)) telegram.BackButton.show();
    else telegram.BackButton.hide();
    telegram.BackButton.onClick(back);
    return () => telegram?.BackButton.offClick(back);
  }, [auth, hasOverlay, page, moduleId, subpageBack.hasHandler]);

  if (auth.state !== 'authenticated') return <><AcademyCityBackdrop /><div className="login-layout"><header className="login-header"><span className="brand"><BrandMark />{t('common:appName')}</span></header>
    <main className="login-main"><p className="eyebrow">{t(telegram ? 'auth.miniapp' : 'auth.browser')}</p><h1>{t('auth.title')}</h1><p className="login-description">{t('auth.description')}</p>
      {auth.state === 'checking' ? <p role="status">{t('auth.checking')}</p> : <>
        {auth.reason && <p className="notice" role="alert">{t(['expired', 'loggedOut', 'logoutFailed'].includes(auth.reason) ? `auth.${auth.reason}` : `common:errors.${auth.reason}`)}</p>}
        {telegram ? <p>{t('auth.reopen')}</p> : methods?.oidc ? <a className="button primary" href="/auth/login">{t('auth.login')}<span aria-hidden="true">&#8599;</span></a>
          : methods ? <p>{t('auth.openTelegram')}</p> : methodsError ? <p className="notice" role="alert">{t(`common:errors.${methodsError}`)}</p> : <p role="status">{t('auth.checking')}</p>}
      </>}
      <div className="login-language"><label htmlFor="login-language">{t('preferences.language')}</label><MiuixSelect id="login-language" value={i18n.resolvedLanguage ?? 'zh-CN'} options={supportedLocales.map((locale) => ({ value: locale, label: t(`common:languages.${locale}`) }))} onChange={(next) => { void setLocale(next); }} /></div>
    </main><footer className="login-footer">{t('tagline')}</footer></div></>;

  const botTimeZone = auth.me.botTimeZone ?? DEFAULT_BOT_TIME_ZONE;
  const clearSensitive = logout || destination !== undefined;

  const renderPage = (item: Page, isCurrent: boolean, stackModules: boolean) => (
    <>
      {isAdmin && item === 'status' && <StatusPage active={isCurrent} timeZone={botTimeZone} />}
      {isAdmin && item === 'groups' && <GroupsPage onDirty={dirtySetters.groups} timeZone={botTimeZone} />}
      {item === 'settings' && (isAdmin
        ? <SettingsPage onDirty={dirtySetters.settings} timeZone={botTimeZone} onSaved={handleLanguageSaved} />
        : <Suspense fallback={<LoadingSkeleton />}><GuestSettingsPage onDirty={dirtySetters.settings} timeZone={botTimeZone} onSaved={handleLanguageSaved} /></Suspense>
      )}
      {item === 'ai' && (isAdmin
        ? <Suspense fallback={<LoadingSkeleton />}><AiAdminPage initialTab={aiTab} onTabChange={handleAiTabChange} onDirty={dirtySetters.ai} clearSensitive={clearSensitive} timeZone={botTimeZone} currentUser={auth.me.user} /></Suspense>
        : <Suspense fallback={<LoadingSkeleton />}><GuestAiPage canUseAi={auth.me.capabilities.ai} initialTab={guestAiTabs.includes(aiTab as GuestAiTab) ? aiTab as GuestAiTab : 'conversations'} onTabChange={next => handleAiTabChange(next)} onDirty={dirtySetters.ai} timeZone={botTimeZone} /></Suspense>
      )}
      {item === 'modules' && (stackModules ? (
        <SubpageStack
          open={Boolean(moduleId)}
          overlay={moduleId ? <Suspense fallback={<LoadingSkeleton />}><ModuleConfigPage moduleId={moduleId} onDirty={dirtySetters.modules} timeZone={botTimeZone} isAdmin={isAdmin} /></Suspense> : null}
        >
          <ModulesPage configure={openModule} restoreScrollY={moduleId ? 0 : modulesScrollY.current} onScrollRestored={handleScrollRestored} isAdmin={isAdmin} />
        </SubpageStack>
      ) : moduleId ? (
        <Suspense fallback={<LoadingSkeleton />}><ModuleConfigPage moduleId={moduleId} onDirty={dirtySetters.modules} timeZone={botTimeZone} isAdmin={isAdmin} /></Suspense>
      ) : (
        <ModulesPage configure={openModule} restoreScrollY={modulesScrollY.current} onScrollRestored={handleScrollRestored} isAdmin={isAdmin} />
      ))}
    </>
  );

  const renderBackAction = (item: Page, isCurrent: boolean) => (
    isCurrent && !telegram && (subpageBack.hasHandler || (item === 'modules' && Boolean(moduleId))) && <PageActions>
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
    </PageActions>
  );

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
      <nav aria-label={t('nav.label')}>{activePages.map((item) => <button key={item} aria-current={page === item ? 'page' : undefined} onClick={() => navigate(item)}><NavIcon page={item} /><span>{t(`nav.${item}`)}</span></button>)}</nav>
      <div className="sidebar-bottom"><span className="help">{t(isAdmin ? (telegram ? 'auth.miniapp' : 'auth.browser') : 'guest.badge')}</span><span className="mono">{auth.me.user.id}</span></div>
    </aside>
    <SubpageBackProvider value={subpageBack.value}>
    {mobilePager ? (
      <div
        className="pager-viewport"
        ref={pagerRef}
        data-locked={pagerLocked ? 'true' : undefined}
        data-subpage={inSubpage ? 'true' : undefined}
      >
        {activePages.map(item => {
          const isCurrent = page === item;
          const isMounted = mountedPages.has(item);
          const paneToolbarTarget = isCurrent ? (tgFullscreen ? (paneToolbars[item] ?? null) : toolbar) : null;
          return (
            <div key={item} className="pager-pane" data-active={isCurrent ? 'true' : undefined} id={isCurrent ? 'main' : undefined} tabIndex={isCurrent ? -1 : undefined}>
              <ToolbarTarget value={paneToolbarTarget}>
                <main className="main-content">
                  <div className="term-eyebrow-row">
                    <div className="term-eyebrow mono" aria-hidden="true">{pageHeaders[item]}</div>
                    {tgFullscreen && <div className="page-actions page-actions-inline" ref={paneToolbarRefs[item]} />}
                  </div>
                  {isMounted ? renderPage(item, isCurrent, true) : <LoadingSkeleton />}
                  {renderBackAction(item, isCurrent)}
                </main>
              </ToolbarTarget>
            </div>
          );
        })}
      </div>
    ) : (
    <ToolbarTarget value={toolbar}><main id="main" className="main-content" tabIndex={-1}>
      <div className="term-eyebrow-row">
        <div className="term-eyebrow mono" aria-hidden="true">{pageHeaders[page]}</div>
        {tgFullscreen && <div className="page-actions page-actions-inline" ref={setToolbar} />}
      </div>
      {renderPage(page, true, false)}
      {renderBackAction(page, true)}
    </main></ToolbarTarget>
    )}
    </SubpageBackProvider>
    {destination && <ConfirmDialog title={t('state.leaveTitle')} confirm={t('state.discard')} onCancel={() => setDestination(undefined)} onConfirm={() => {
      const target = destination;
      setDestination(undefined);
      clearAllDirty();
      if (target.kind === 'subpage-back') {
        subpageBack.triggerBack();
        return;
      }
      const nextAiTab = target.page === 'ai' ? (target.aiTab ?? 'models') : 'models';
      setPage(target.page); setModuleId(target.moduleId); setAiTab(nextAiTab);
      writeRoute(target.page, target.moduleId, false, target.page === 'ai' ? nextAiTab : undefined);
      if (mobilePager) window.requestAnimationFrame(() => scrollPagerTo(target.page));
    }}><p>{t('state.leaveHelp')}</p></ConfirmDialog>}
    {logout && <ConfirmDialog title={t('auth.logoutTitle')} confirm={t('common:actions.logout')} busy={busy} onCancel={() => setLogout(false)} onConfirm={() => {
      if (busy) return; setBusy(true);
      void request('/auth/logout', 'POST', {}).then(() => 'loggedOut', () => 'logoutFailed').then((reason) => {
        clearSession(); clearAllDirty(); setLogout(false); setBusy(false); setModuleId(undefined); setPage('status'); setAuth({ state: 'signedOut', reason });
      });
    }}><p>{t('auth.logoutHelp')}</p>{dirty && <p className="error-text">{t('state.leaveHelp')}</p>}</ConfirmDialog>}
  </div></>;
}
