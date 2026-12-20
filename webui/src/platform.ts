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

export function useTheme() {
  useEffect(() => {
    if (telegram) {
      try { telegram.setHeaderColor?.(THEME_BG); } catch { /* ignore unsupported client versions */ }
      try { telegram.setBackgroundColor?.(THEME_BG); } catch { /* ignore unsupported client versions */ }
      try { telegram.setBottomBarColor?.(THEME_BG); } catch { /* ignore unsupported client versions */ }
      try { telegram.disableVerticalSwipes?.(); } catch { /* ignore unsupported client versions */ }
    }
    function sync() {
      document.documentElement.dataset.theme = 'dark';
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const inset = (telegram?.safeAreaInset?.[side] ?? 0) + (telegram?.contentSafeAreaInset?.[side] ?? 0);
        document.documentElement.style.setProperty(`--tg-inset-${side}`, `${Math.max(0, inset)}px`);
      }
    }
    sync();
    for (const event of INSET_EVENTS) telegram?.onEvent(event, sync);
    return () => {
      for (const event of INSET_EVENTS) telegram?.offEvent(event, sync);
    };
  }, []);
}
