import { useEffect } from 'react';

interface Insets { top: number; bottom: number; left: number; right: number }
export interface TelegramApp {
  initData: string;
  colorScheme: 'light' | 'dark';
  themeParams?: { bg_color?: string; secondary_bg_color?: string; text_color?: string; hint_color?: string; link_color?: string };
  safeAreaInset?: Insets;
  contentSafeAreaInset?: Insets;
  ready(): void;
  expand(): void;
  onEvent(name: string, handler: () => void): void;
  offEvent(name: string, handler: () => void): void;
  BackButton: { show(): void; hide(): void; onClick(handler: () => void): void; offClick(handler: () => void): void };
}
declare global { interface Window { Telegram?: { WebApp?: TelegramApp } } }

export const telegram = window.Telegram?.WebApp?.initData ? window.Telegram.WebApp : undefined;

export function useTheme() {
  useEffect(() => {
    function sync() {
      document.documentElement.dataset.theme = 'dark';
      for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const inset = (telegram?.safeAreaInset?.[side] ?? 0) + (telegram?.contentSafeAreaInset?.[side] ?? 0);
        document.documentElement.style.setProperty(`--tg-inset-${side}`, `${Math.max(0, inset)}px`);
      }
    }
    sync();
    for (const event of ['safeAreaChanged', 'contentSafeAreaChanged']) telegram?.onEvent(event, sync);
    return () => {
      for (const event of ['safeAreaChanged', 'contentSafeAreaChanged']) telegram?.offEvent(event, sync);
    };
  }, []);
}
