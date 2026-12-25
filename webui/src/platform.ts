import { useEffect, useState } from 'react';

interface Insets { top: number; bottom: number; left: number; right: number }
interface TelegramApp {
  initData: string;
  safeAreaInset?: Insets;
  contentSafeAreaInset?: Insets;
  isFullscreen?: boolean;
  ready(): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  enableClosingConfirmation?(): void;
  disableClosingConfirmation?(): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  setBottomBarColor?(color: string): void;
  onEvent(name: string, handler: () => void): void;
  offEvent(name: string, handler: () => void): void;
  BackButton: { show(): void; hide(): void; onClick(handler: () => void): void; offClick(handler: () => void): void };
  HapticFeedback?: {
    impactOccurred(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft'): void;
  };
}
declare global { interface Window { Telegram?: { WebApp?: TelegramApp } } }

export const telegram = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

function readTelegramFullscreen(): boolean {
  return Boolean(telegram && (telegram.isFullscreen || (telegram.contentSafeAreaInset?.top ?? 0) > 0));
}

export function useTelegramFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(readTelegramFullscreen);
  useEffect(() => {
    if (!telegram) return;
    const update = () => setFullscreen(readTelegramFullscreen());
    update();
    for (const event of ['fullscreenChanged', 'contentSafeAreaChanged', 'safeAreaChanged', 'viewportChanged'] as const) {
      telegram.onEvent(event, update);
    }
    return () => {
      for (const event of ['fullscreenChanged', 'contentSafeAreaChanged', 'safeAreaChanged', 'viewportChanged'] as const) {
        telegram?.offEvent(event, update);
      }
    };
  }, []);
  return fullscreen;
}

export const haptic = {
  impact(style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft' = 'soft') {
    try { telegram?.HapticFeedback?.impactOccurred(style); } catch {}
  },
};

function scrollContainer(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.pager-pane[data-active="true"]') ?? document.getElementById('root');
}

export function getScrollTop(): number {
  const root = scrollContainer();
  return root ? root.scrollTop : window.scrollY;
}

export function scrollToTop(top = 0, behavior: ScrollBehavior = 'instant'): void {
  const root = scrollContainer();
  if (root) root.scrollTo({ top, behavior });
  else window.scrollTo({ top, behavior });
}

export const FOCUSABLE_SELECTOR = [
  'button:not(:disabled)',
  '[href]',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function trapFocusKeyDown(event: KeyboardEvent, container: HTMLElement | null): void {
  if (event.key !== 'Tab' || !container) return;
  const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
  if (!items.length) return;
  const first = items[0]!;
  const last = items.at(-1)!;
  if (event.shiftKey && (document.activeElement === first || !container.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function scrollByDelta(top: number, behavior: ScrollBehavior = 'smooth'): void {
  const root = scrollContainer();
  if (root) root.scrollBy({ top, behavior });
  else window.scrollBy({ top, behavior });
}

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
    scrollByDelta(delta, 'smooth');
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
      const sysTop = Math.max(0, telegram?.safeAreaInset?.top ?? 0);
      const contentTop = Math.max(0, telegram?.contentSafeAreaInset?.top ?? 0);
      const isFullscreen = readTelegramFullscreen();
      if (isFullscreen) document.documentElement.dataset.tgFullscreen = 'true';
      else delete document.documentElement.dataset.tgFullscreen;
      document.documentElement.style.setProperty('--tg-sys-top', `${sysTop}px`);
      document.documentElement.style.setProperty('--tg-content-top', `${contentTop}px`);
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const inset = (telegram?.safeAreaInset?.[side] ?? 0) + (telegram?.contentSafeAreaInset?.[side] ?? 0);
        document.documentElement.style.setProperty(`--tg-inset-${side}`, `${Math.max(0, inset)}px`);
      }
      onViewportChange();
    }

    const BOUNCE_LIMIT = 100;
    const BOUNCE_FACTOR = 0.5;
    const PAGER_SNAP_MS = 170;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let startAt = 0;
    let axis: 'none' | 'x' | 'y' = 'none';
    let allowSwipeX = false;
    let activeScroller: HTMLElement | null = null;
    let bouncePull = 0;
    let bounceTarget: HTMLElement | null = null;
    let bounceRaf: number | undefined;
    let bounceResetTimer: number | undefined;
    let pagerEl: HTMLElement | null = null;
    let pagerStartLeft = 0;
    let pagerSnapRaf: number | undefined;
    let subpageDragX = 0;
    let subpageTarget: HTMLElement | null = null;
    let subpageRaf: number | undefined;
    let subpageResetTimer: number | undefined;

    function dampPull(raw: number): number {
      const abs = Math.abs(raw);
      const damped = (BOUNCE_LIMIT * abs * BOUNCE_FACTOR) / (BOUNCE_LIMIT + abs * BOUNCE_FACTOR);
      return raw >= 0 ? damped : -damped;
    }

    function cancelBounceRaf() {
      if (bounceRaf !== undefined) {
        window.cancelAnimationFrame(bounceRaf);
        bounceRaf = undefined;
      }
    }

    function clearBounceImmediate() {
      cancelBounceRaf();
      if (bounceResetTimer !== undefined) {
        window.clearTimeout(bounceResetTimer);
        bounceResetTimer = undefined;
      }
      if (bounceTarget) {
        bounceTarget.style.willChange = '';
        bounceTarget.style.transition = '';
        bounceTarget.style.transform = '';
        bounceTarget = null;
      }
      bouncePull = 0;
    }

    function releaseBounce() {
      cancelBounceRaf();
      if (!bounceTarget || bouncePull === 0) {
        bouncePull = 0;
        return;
      }
      const target = bounceTarget;
      bouncePull = 0;
      target.style.transition = 'transform 260ms cubic-bezier(.2, .9, .3, 1)';
      target.style.transform = 'translate3d(0, 0, 0)';
      if (bounceResetTimer !== undefined) window.clearTimeout(bounceResetTimer);
      bounceResetTimer = window.setTimeout(() => {
        bounceResetTimer = undefined;
        target.style.willChange = '';
        target.style.transition = '';
        target.style.transform = '';
        if (bounceTarget === target) bounceTarget = null;
      }, 280);
    }

    function scheduleBouncePaint() {
      if (bounceRaf !== undefined) return;
      bounceRaf = window.requestAnimationFrame(() => {
        bounceRaf = undefined;
        if (!bounceTarget || bouncePull === 0) return;
        bounceTarget.style.transform = `translate3d(0, ${dampPull(bouncePull).toFixed(1)}px, 0)`;
      });
    }

    function applyBounce(nextPull: number) {
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const target = bounceTarget
        ?? document.querySelector<HTMLElement>('.pager-pane[data-active="true"] > .main-content')
        ?? document.querySelector<HTMLElement>('.main-content')
        ?? document.querySelector<HTMLElement>('.login-layout');
      if (!target) return;
      if (bounceResetTimer !== undefined) {
        window.clearTimeout(bounceResetTimer);
        bounceResetTimer = undefined;
      }
      if (bounceTarget !== target) {
        bounceTarget = target;
        target.style.willChange = 'transform';
        target.style.transition = 'none';
      }
      bouncePull = nextPull;
      if (Math.abs(nextPull) < 0.5) {
        clearBounceImmediate();
        return;
      }
      scheduleBouncePaint();
    }

    function cancelPagerSnap() {
      if (pagerSnapRaf !== undefined) {
        window.cancelAnimationFrame(pagerSnapRaf);
        pagerSnapRaf = undefined;
      }
      if (pagerEl) {
        pagerEl.style.overflowX = '';
      }
    }

    function snapPager(el: HTMLElement, fromLeft: number, startLeft: number, dt: number) {
      const width = el.clientWidth;
      if (width <= 0) return;
      const paneCount = Math.max(1, el.children.length);
      const startIdx = Math.max(0, Math.min(paneCount - 1, Math.round(startLeft / width)));
      const delta = fromLeft - startLeft;
      const vx = delta / Math.max(1, dt);
      let targetIdx = startIdx;
      if (delta > width * 0.16 || (vx > 0.28 && delta > 20)) {
        targetIdx = Math.min(paneCount - 1, startIdx + 1);
      } else if (delta < -width * 0.16 || (vx < -0.28 && delta < -20)) {
        targetIdx = Math.max(0, startIdx - 1);
      }
      const targetLeft = targetIdx * width;
      window.dispatchEvent(new CustomEvent<number>('misaka:pager-target', { detail: targetIdx }));
      if (Math.abs(fromLeft - targetLeft) < 1) {
        el.scrollLeft = targetLeft;
        return;
      }
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        el.scrollLeft = targetLeft;
        return;
      }
      cancelPagerSnap();
      pagerEl = el;
      el.style.overflowX = 'hidden';
      const animStart = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - animStart) / PAGER_SNAP_MS);
        const eased = 1 - (1 - progress) ** 3;
        el.scrollLeft = fromLeft + (targetLeft - fromLeft) * eased;
        if (progress < 1) {
          pagerSnapRaf = window.requestAnimationFrame(step);
        } else {
          pagerSnapRaf = undefined;
          el.scrollLeft = targetLeft;
          el.style.overflowX = '';
        }
      };
      pagerSnapRaf = window.requestAnimationFrame(step);
    }

    function cancelSubpageRaf() {
      if (subpageRaf !== undefined) {
        window.cancelAnimationFrame(subpageRaf);
        subpageRaf = undefined;
      }
    }

    function clearSubpageDragImmediate() {
      cancelSubpageRaf();
      if (subpageResetTimer !== undefined) {
        window.clearTimeout(subpageResetTimer);
        subpageResetTimer = undefined;
      }
      if (subpageTarget) {
        subpageTarget.style.willChange = '';
        subpageTarget.style.transition = '';
        subpageTarget.style.transform = '';
        subpageTarget = null;
      }
      subpageDragX = 0;
    }

    function scheduleSubpagePaint() {
      if (subpageRaf !== undefined) return;
      subpageRaf = window.requestAnimationFrame(() => {
        subpageRaf = undefined;
        if (!subpageTarget) return;
        subpageTarget.style.transform = `translate3d(${subpageDragX.toFixed(1)}px, 0, 0)`;
      });
    }

    function applySubpageDrag(nextX: number) {
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const target = subpageTarget
        ?? document.querySelector<HTMLElement>('.pager-pane[data-active="true"] > .main-content')
        ?? document.querySelector<HTMLElement>('.main-content');
      if (!target) return;
      if (subpageResetTimer !== undefined) {
        window.clearTimeout(subpageResetTimer);
        subpageResetTimer = undefined;
      }
      if (subpageTarget !== target) {
        subpageTarget = target;
        target.style.willChange = 'transform';
        target.style.transition = 'none';
      }
      subpageDragX = Math.max(0, nextX);
      scheduleSubpagePaint();
    }

    function releaseSubpageDrag(commit: boolean) {
      cancelSubpageRaf();
      const target = subpageTarget;
      const dragged = subpageDragX;
      subpageDragX = 0;
      if (!target || dragged <= 0) {
        if (commit) window.dispatchEvent(new CustomEvent<'left' | 'right'>('misaka:swipe', { detail: 'right' }));
        return;
      }
      if (commit) {
        const exitX = Math.min(window.innerWidth * 0.42, 180);
        target.style.transition = 'transform 130ms cubic-bezier(.22, 1, .36, 1)';
        target.style.transform = `translate3d(${exitX.toFixed(0)}px, 0, 0)`;
        if (subpageResetTimer !== undefined) window.clearTimeout(subpageResetTimer);
        subpageResetTimer = window.setTimeout(() => {
          subpageResetTimer = undefined;
          target.style.willChange = '';
          target.style.transition = '';
          target.style.transform = '';
          if (subpageTarget === target) subpageTarget = null;
          window.dispatchEvent(new CustomEvent<'left' | 'right'>('misaka:swipe', { detail: 'right' }));
        }, 125);
        return;
      }
      target.style.transition = 'transform 170ms cubic-bezier(.2, .9, .3, 1)';
      target.style.transform = 'translate3d(0, 0, 0)';
      if (subpageResetTimer !== undefined) window.clearTimeout(subpageResetTimer);
      subpageResetTimer = window.setTimeout(() => {
        subpageResetTimer = undefined;
        target.style.willChange = '';
        target.style.transition = '';
        target.style.transform = '';
        if (subpageTarget === target) subpageTarget = null;
      }, 190);
    }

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

    function findVerticalScroller(target: EventTarget | null): HTMLElement | null {
      const root = scrollContainer();
      let node = target instanceof Element ? target : null;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
          const oy = window.getComputedStyle(node).overflowY;
          if (oy === 'auto' || oy === 'scroll') return node;
        }
        if (node === root) break;
        node = node.parentElement;
      }
      return root;
    }

    let pagerNativeX = false;
    let allowSubpageBackDrag = false;

    function onTouchStart(event: TouchEvent) {
      if (bounceResetTimer !== undefined) clearBounceImmediate();
      if (subpageResetTimer !== undefined) clearSubpageDragImmediate();
      cancelPagerSnap();
      axis = 'none';
      activeScroller = null;
      pagerNativeX = false;
      allowSubpageBackDrag = false;
      if (event.touches.length !== 1) {
        allowSwipeX = false;
        return;
      }
      const touch = event.touches[0]!;
      startX = lastX = touch.clientX;
      startY = lastY = touch.clientY;
      startAt = Date.now();
      const overlayOpen = Boolean(document.querySelector('dialog[open], .miuix-select-menu, .miuix-dt-popover'));
      const pager = document.querySelector<HTMLElement>('.pager-viewport');
      pagerNativeX = Boolean(pager && pager.dataset.locked !== 'true' && !overlayOpen);
      if (pagerNativeX && pager) {
        pagerEl = pager;
        pagerStartLeft = pager.scrollLeft;
      } else {
        pagerEl = null;
      }
      allowSubpageBackDrag = Boolean(pager && pager.dataset.subpage === 'true' && !overlayOpen && !hasHorizontalScroll(event.target));
      allowSwipeX = !pagerNativeX && !overlayOpen && !hasHorizontalScroll(event.target);
      activeScroller = findVerticalScroller(event.target);
    }

    function onTouchMove(event: TouchEvent) {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      const dy = touch.clientY - lastY;
      lastX = touch.clientX;
      lastY = touch.clientY;
      const totalDx = touch.clientX - startX;
      const totalDy = touch.clientY - startY;

      if (axis === 'none') {
        if (Math.hypot(totalDx, totalDy) < 8) return;
        axis = (pagerNativeX || allowSwipeX) && Math.abs(totalDx) > Math.abs(totalDy) * 1.15 ? 'x' : 'y';
        if (axis === 'y' && pagerNativeX && pagerEl && Math.abs(pagerEl.scrollLeft - pagerStartLeft) > 0.5) {
          pagerEl.scrollLeft = pagerStartLeft;
        }
      }

      if (axis === 'x') {
        if (pagerNativeX) return;
        if (event.cancelable) event.preventDefault();
        if (allowSubpageBackDrag && totalDx > 0) {
          applySubpageDrag(totalDx);
        } else if (subpageDragX > 0) {
          applySubpageDrag(0);
        }
        return;
      }

      if (!event.cancelable) return;
      if (bouncePull !== 0) {
        const nextPull = bouncePull + dy;
        if ((bouncePull > 0 && nextPull <= 0) || (bouncePull < 0 && nextPull >= 0)) {
          clearBounceImmediate();
          return;
        }
        event.preventDefault();
        applyBounce(nextPull);
        return;
      }

      const scroller = activeScroller;
      if (!scroller) return;
      const maxScroll = scroller.scrollHeight - scroller.clientHeight;
      const atTop = scroller.scrollTop <= 0;
      const atBottom = scroller.scrollTop >= maxScroll - 1;
      if (maxScroll <= 1 || (dy > 0 && atTop) || (dy < 0 && atBottom)) {
        event.preventDefault();
        if (scroller === scrollContainer() && !document.querySelector('dialog[open], .miuix-select-menu, .miuix-dt-popover')) {
          applyBounce(dy);
        }
      }
    }

    function onTouchEnd() {
      const dt = Date.now() - startAt;
      if (axis === 'x' && pagerNativeX && pagerEl) {
        snapPager(pagerEl, pagerEl.scrollLeft, pagerStartLeft, dt);
      } else if (axis === 'x' && !pagerNativeX) {
        const dx = lastX - startX;
        const vx = dx / Math.max(1, dt);
        if (allowSubpageBackDrag) {
          const commit = dx >= 68 || (vx >= 0.3 && dx >= 28);
          releaseSubpageDrag(commit);
        } else if (dt < 800 && Math.abs(dx) >= 48) {
          window.dispatchEvent(new CustomEvent<'left' | 'right'>('misaka:swipe', { detail: dx > 0 ? 'right' : 'left' }));
        }
      } else {
        releaseBounce();
        if (pagerNativeX && pagerEl && pagerEl.clientWidth > 0) {
          const aligned = Math.round(pagerEl.scrollLeft / pagerEl.clientWidth) * pagerEl.clientWidth;
          if (Math.abs(pagerEl.scrollLeft - aligned) > 0.5) pagerEl.scrollLeft = aligned;
        }
      }
      axis = 'none';
      activeScroller = null;
      pagerNativeX = false;
      allowSubpageBackDrag = false;
    }

    function onTouchCancel() {
      releaseBounce();
      if (subpageDragX > 0) releaseSubpageDrag(false);
      if (axis === 'x' && pagerNativeX && pagerEl) {
        snapPager(pagerEl, pagerEl.scrollLeft, pagerStartLeft, 999);
      }
      axis = 'none';
      activeScroller = null;
      pagerNativeX = false;
      allowSubpageBackDrag = false;
    }

    sync();
    document.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true });
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchCancel, { passive: true });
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
      clearBounceImmediate();
      clearSubpageDragImmediate();
      cancelPagerSnap();
      if (focusBlurTimer !== undefined) window.clearTimeout(focusBlurTimer);
      setKeyboardAttr(false);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchCancel);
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
