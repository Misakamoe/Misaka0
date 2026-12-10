export const DEFAULT_BOT_TIME_ZONE = 'Asia/Shanghai';

export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function resolveBotTimeZone(envTimeZone?: string): string {
  const explicit = envTimeZone?.trim();
  if (explicit && isValidTimeZone(explicit)) return explicit;
  return DEFAULT_BOT_TIME_ZONE;
}

export function formatDateTime(
  value: Date | number | string,
  locale: string,
  timeZone: string,
  options: {
    dateStyle?: 'full' | 'long' | 'medium' | 'short';
    timeStyle?: 'full' | 'long' | 'medium' | 'short';
    showZone?: boolean;
  } = {},
): string {
  const resolvedZone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_BOT_TIME_ZONE;
  const formatted = new Intl.DateTimeFormat(locale, {
    dateStyle: options.dateStyle ?? 'medium',
    timeStyle: options.timeStyle ?? 'short',
    timeZone: resolvedZone,
  }).format(typeof value === 'string' || typeof value === 'number' ? new Date(value) : value);
  return options.showZone ? `${formatted} (${resolvedZone})` : formatted;
}
