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
  HapticFeedback?: {
    impactOccurred(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft'): void;
    notificationOccurred(type: 'error' | 'success' | 'warning'): void;
    selectionChanged(): void;
  };
}
declare global { interface Window { Telegram?: { WebApp?: TelegramApp } } }

export const telegram = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

export const haptic = {
  selection() {
    try { telegram?.HapticFeedback?.selectionChanged(); } catch {}
  },
  impact(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft' = 'light') {
    try { telegram?.HapticFeedback?.impactOccurred(style); } catch {}
  },
  notify(type: 'error' | 'success' | 'warning') {
    try { telegram?.HapticFeedback?.notificationOccurred(type); } catch {}
  },
};

const THEME_BG = '#02050b';
const INSET_EVENTS = ['safeAreaChanged', 'contentSafeAreaChanged', 'fullscreenChanged', 'viewportChanged'] as const;
const KEYBOARD_OPEN_SHRINK_PX = 100;
const KEYBOARD_CLOSE_SHRINK_PX = 70;
const KEYBOARD_PENDING_MS = 700;
const KEYBOARD_BLUR_DELAY_MS = 120;
const KEYBOARD_BLUR_SETTLE_MS = 450;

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

function currentViewportHeight(): number {
  const vv = window.visualViewport;
  return vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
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

    let baselineWidth = window.innerWidth;
    let baselineHeight = Math.max(window.innerHeight, window.visualViewport?.height ?? 0);
    let lastPointerWasTouch = false;
    let keyboardPending = false;
    let keyboardConfirmed = false;
    let focusBlurTimer: number | undefined;
    let pendingTimer: number | undefined;
    let blurSettleTimer: number | undefined;
    const scrollTimers: number[] = [];

    function isLikelySoftKeyboard(): boolean {
      return lastPointerWasTouch || Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    }

    function clearScrollTimers() {
      while (scrollTimers.length) {
        window.clearTimeout(scrollTimers.pop());
      }
    }

    function clearPendingTimer() {
      if (pendingTimer !== undefined) {
        window.clearTimeout(pendingTimer);
        pendingTimer = undefined;
      }
    }

    function clearBlurSettleTimer() {
      if (blurSettleTimer !== undefined) {
        window.clearTimeout(blurSettleTimer);
        blurSettleTimer = undefined;
      }
    }

    function setKeyboardAttr(open: boolean) {
      if (open) {
        document.documentElement.dataset.keyboard = 'open';
      } else {
        delete document.documentElement.dataset.keyboard;
      }
    }

    function scheduleScroll(target: HTMLElement) {
      clearScrollTimers();
      requestAnimationFrame(() => scrollFocusedInputIntoView(target));
      scrollTimers.push(window.setTimeout(() => {
        if (document.activeElement === target) scrollFocusedInputIntoView(target);
      }, 150));
      scrollTimers.push(window.setTimeout(() => {
        if (document.activeElement === target) scrollFocusedInputIntoView(target);
      }, 360));
    }

    function updateBaseline(forceReset = false) {
      const measured = Math.max(window.innerHeight, window.visualViewport?.height ?? 0);
      if (forceReset || Math.abs(window.innerWidth - baselineWidth) > 40) {
        baselineWidth = window.innerWidth;
        baselineHeight = measured;
      } else {
        baselineHeight = Math.max(baselineHeight, measured);
      }
    }

    function beginPendingKeyboard() {
      clearBlurSettleTimer();
      if (keyboardConfirmed) return;
      keyboardPending = true;
      clearPendingTimer();
      pendingTimer = window.setTimeout(() => {
        pendingTimer = undefined;
        keyboardPending = false;
        syncKeyboardState();
      }, KEYBOARD_PENDING_MS);
    }

    function syncKeyboardState() {
      updateBaseline();
      const active = document.activeElement;
      const focused = isTextEntryElement(active);
      const height = currentViewportHeight();
      const delta = baselineHeight - height;
      const shrunk = keyboardConfirmed
        ? delta > KEYBOARD_CLOSE_SHRINK_PX
        : delta > KEYBOARD_OPEN_SHRINK_PX;

      if (shrunk && (focused || keyboardConfirmed || keyboardPending)) {
        keyboardConfirmed = true;
        keyboardPending = false;
        clearPendingTimer();
        if (focused) clearBlurSettleTimer();
        setKeyboardAttr(true);
        return;
      }

      keyboardConfirmed = false;
      if (focused && keyboardPending) {
        setKeyboardAttr(true);
      } else {
        keyboardPending = false;
        clearPendingTimer();
        clearBlurSettleTimer();
        setKeyboardAttr(false);
      }
    }

    function onPointerDown(event: PointerEvent) {
      lastPointerWasTouch = event.pointerType === 'touch' || event.pointerType === 'pen';
    }

    function onFocusIn(event: FocusEvent) {
      if (focusBlurTimer !== undefined) {
        window.clearTimeout(focusBlurTimer);
        focusBlurTimer = undefined;
      }
      clearBlurSettleTimer();
      if (!isTextEntryElement(event.target)) {
        keyboardPending = false;
        clearPendingTimer();
        syncKeyboardState();
        return;
      }
      if (isLikelySoftKeyboard()) {
        beginPendingKeyboard();
      }
      syncKeyboardState();
      if (isNarrowOrTouchViewport()) {
        scheduleScroll(event.target);
      }
    }

    function onClick(event: MouseEvent) {
      if (
        isLikelySoftKeyboard()
        && isTextEntryElement(event.target)
        && document.activeElement === event.target
        && document.documentElement.dataset.keyboard !== 'open'
      ) {
        beginPendingKeyboard();
        syncKeyboardState();
        if (isNarrowOrTouchViewport()) {
          scheduleScroll(event.target);
        }
      }
    }

    function onFocusOut() {
      if (focusBlurTimer !== undefined) window.clearTimeout(focusBlurTimer);
      focusBlurTimer = window.setTimeout(() => {
        focusBlurTimer = undefined;
        if (isTextEntryElement(document.activeElement)) return;
        keyboardPending = false;
        clearPendingTimer();
        syncKeyboardState();
        if (keyboardConfirmed) {
          clearBlurSettleTimer();
          blurSettleTimer = window.setTimeout(() => {
            blurSettleTimer = undefined;
            if (!isTextEntryElement(document.activeElement)) {
              updateBaseline(true);
              keyboardConfirmed = false;
              setKeyboardAttr(false);
            }
          }, KEYBOARD_BLUR_SETTLE_MS);
        }
      }, KEYBOARD_BLUR_DELAY_MS);
    }

    function onViewportChange() {
      const wasOpen = document.documentElement.dataset.keyboard === 'open';
      syncKeyboardState();
      const isOpen = document.documentElement.dataset.keyboard === 'open';
      const active = document.activeElement;
      if (isOpen && isTextEntryElement(active) && isNarrowOrTouchViewport()) {
        scheduleScroll(active);
      } else if (wasOpen && !isOpen) {
        clearScrollTimers();
      }
    }

    function onFullscreenChanged() {
      if (!isTextEntryElement(document.activeElement) && !keyboardConfirmed) {
        updateBaseline(true);
      }
      sync();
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
    document.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true });
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('click', onClick, true);
    window.addEventListener('resize', onViewportChange);
    window.visualViewport?.addEventListener('resize', onViewportChange);
    for (const event of INSET_EVENTS) {
      telegram?.onEvent(event, event === 'fullscreenChanged' ? onFullscreenChanged : sync);
    }
    return () => {
      clearScrollTimers();
      clearPendingTimer();
      clearBlurSettleTimer();
      if (focusBlurTimer !== undefined) window.clearTimeout(focusBlurTimer);
      setKeyboardAttr(false);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('resize', onViewportChange);
      window.visualViewport?.removeEventListener('resize', onViewportChange);
      for (const event of INSET_EVENTS) {
        telegram?.offEvent(event, event === 'fullscreenChanged' ? onFullscreenChanged : sync);
      }
    };
  }, []);
}
