import { useEffect } from 'react';

interface Insets { top: number; bottom: number; left: number; right: number }
interface TelegramApp {
  initData: string;
  safeAreaInset?: Insets;
  contentSafeAreaInset?: Insets;
  isFullscreen?: boolean;
  ready(): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  setBottomBarColor?(color: string): void;
  onEvent(name: string, handler: () => void): void;
  offEvent(name: string, handler: () => void): void;
  BackButton: { show(): void; hide(): void; onClick(handler: () => void): void; offClick(handler: () => void): void };
}
declare global { interface Window { Telegram?: { WebApp?: TelegramApp } } }

export const telegram = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

const THEME_BG = '#02050b';
const INSET_EVENTS = ['safeAreaChanged', 'contentSafeAreaChanged', 'fullscreenChanged', 'viewportChanged'] as const;

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'range', 'color', 'hidden',
]);

function isTextEntryElement(node: EventTarget | null): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  if (node instanceof HTMLTextAreaElement) return !node.readOnly && !node.disabled;
  if (node instanceof HTMLInputElement) {
    return !node.readOnly && !node.disabled && !NON_TEXT_INPUT_TYPES.has(node.type.toLowerCase());
  }
  return node.isContentEditable;
}

function isNarrowOrTouchViewport(): boolean {
  return window.innerWidth <= 1000 || window.matchMedia?.('(pointer: coarse)').matches;
}

function scrollFocusedInputIntoView(target: HTMLElement): void {
  const vv = window.visualViewport;
  const viewHeight = vv?.height ?? window.innerHeight;
  const viewTop = vv?.offsetTop ?? 0;
  const topbar = document.querySelector<HTMLElement>('.topbar');
  const topInset = (topbar ? topbar.getBoundingClientRect().height : 56) + 18;
  const bottomMargin = 24;
  const rect = target.getBoundingClientRect();
  const visibleTop = viewTop + topInset;
  const visibleBottom = viewTop + viewHeight - bottomMargin;

  if (rect.top >= visibleTop && rect.bottom <= visibleBottom) return;

  // Prefer scrolling inside an enclosing dialog or scrollable modal if present
  const dialog = target.closest('dialog');
  if (dialog) {
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }

  const targetCenterOffset = Math.max(topInset, Math.min(viewHeight * 0.36, viewHeight - rect.height - bottomMargin));
  const delta = rect.top - (viewTop + targetCenterOffset);
  if (Math.abs(delta) > 4) {
    window.scrollBy({ top: delta, behavior: 'smooth' });
  }
}

export function useTheme() {
  useEffect(() => {
    if (telegram) {
      try { telegram.setHeaderColor?.(THEME_BG); } catch {}
      try { telegram.setBackgroundColor?.(THEME_BG); } catch {}
      try { telegram.setBottomBarColor?.(THEME_BG); } catch {}
      try { telegram.disableVerticalSwipes?.(); } catch {}
    }

    let focusBlurTimer: number | undefined;
    const scrollTimers: number[] = [];

    function clearScrollTimers() {
      while (scrollTimers.length) {
        window.clearTimeout(scrollTimers.pop());
      }
    }

    function scheduleScroll(target: HTMLElement) {
      clearScrollTimers();
      requestAnimationFrame(() => scrollFocusedInputIntoView(target));
      // Soft keyboards on Android / iOS / Telegram Mini App animate open asynchronously
      scrollTimers.push(window.setTimeout(() => {
        if (document.activeElement === target) scrollFocusedInputIntoView(target);
      }, 150));
      scrollTimers.push(window.setTimeout(() => {
        if (document.activeElement === target) scrollFocusedInputIntoView(target);
      }, 360));
    }

    function syncKeyboardState() {
      const active = document.activeElement;
      const focused = isTextEntryElement(active);
      const vv = window.visualViewport;
      const shrunk = vv ? (window.innerHeight - vv.height > 100) : false;
      if (focused && (isNarrowOrTouchViewport() || shrunk)) {
        document.documentElement.dataset.keyboard = 'open';
      } else {
        delete document.documentElement.dataset.keyboard;
      }
    }

    function onFocusIn(event: FocusEvent) {
      if (focusBlurTimer !== undefined) {
        window.clearTimeout(focusBlurTimer);
        focusBlurTimer = undefined;
      }
      if (!isTextEntryElement(event.target)) {
        syncKeyboardState();
        return;
      }
      syncKeyboardState();
      if (isNarrowOrTouchViewport()) {
        scheduleScroll(event.target);
      }
    }

    function onFocusOut() {
      if (focusBlurTimer !== undefined) window.clearTimeout(focusBlurTimer);
      focusBlurTimer = window.setTimeout(() => {
        focusBlurTimer = undefined;
        syncKeyboardState();
      }, 120);
    }

    function onViewportChange() {
      syncKeyboardState();
      const active = document.activeElement;
      if (isTextEntryElement(active) && isNarrowOrTouchViewport()) {
        scheduleScroll(active);
      }
    }

    function sync() {
      document.documentElement.dataset.theme = 'dark';
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const inset = (telegram?.safeAreaInset?.[side] ?? 0) + (telegram?.contentSafeAreaInset?.[side] ?? 0);
        document.documentElement.style.setProperty(`--tg-inset-${side}`, `${Math.max(0, inset)}px`);
      }
      onViewportChange();
    }

    sync();
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    window.visualViewport?.addEventListener('resize', onViewportChange);
    for (const event of INSET_EVENTS) telegram?.onEvent(event, sync);
    return () => {
      clearScrollTimers();
      if (focusBlurTimer !== undefined) window.clearTimeout(focusBlurTimer);
      delete document.documentElement.dataset.keyboard;
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      window.visualViewport?.removeEventListener('resize', onViewportChange);
      for (const event of INSET_EVENTS) telegram?.offEvent(event, sync);
    };
  }, []);
}
