import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { supportedLocales, type Locale } from '../../shared/schemas';
import { negotiateLocale } from '../../shared/locales/normalize';

type Bundle = { common: Record<string, unknown>; web: Record<string, unknown> };

const loaders: Record<Locale, () => Promise<Bundle>> = {
  en: async () => {
    const [common, web] = await Promise.all([
      import('../../shared/locales/en/common.json'),
      import('../../shared/locales/en/web.json'),
    ]);
    return { common: common.default, web: web.default };
  },
  'zh-CN': async () => {
    const [common, web] = await Promise.all([
      import('../../shared/locales/zh-CN/common.json'),
      import('../../shared/locales/zh-CN/web.json'),
    ]);
    return { common: common.default, web: web.default };
  },
  'zh-TW': async () => {
    const [common, web] = await Promise.all([
      import('../../shared/locales/zh-TW/common.json'),
      import('../../shared/locales/zh-TW/web.json'),
    ]);
    return { common: common.default, web: web.default };
  },
  ja: async () => {
    const [common, web] = await Promise.all([
      import('../../shared/locales/ja/common.json'),
      import('../../shared/locales/ja/web.json'),
    ]);
    return { common: common.default, web: web.default };
  },
};

const loaded = new Set<Locale>();

function resolveSupported(value: string | undefined): Locale {
  return supportedLocales.includes(value as Locale) ? (value as Locale) : 'zh-CN';
}

async function ensureLocale(locale: Locale): Promise<void> {
  if (loaded.has(locale)) return;
  const bundle = await loaders[locale]();
  if (!i18n.hasResourceBundle(locale, 'common')) i18n.addResourceBundle(locale, 'common', bundle.common, true, true);
  if (!i18n.hasResourceBundle(locale, 'web')) i18n.addResourceBundle(locale, 'web', bundle.web, true, true);
  loaded.add(locale);
}

const initialLocale: Locale = negotiateLocale(navigator.languages?.join(',') || navigator.language) ?? 'zh-CN';
const initialBundles = await Promise.all([
  loaders.en(),
  initialLocale === 'en' ? Promise.resolve(undefined) : loaders[initialLocale](),
]);

const resources: Record<string, Bundle> = { en: initialBundles[0] };
loaded.add('en');
if (initialLocale !== 'en' && initialBundles[1]) {
  resources[initialLocale] = initialBundles[1];
  loaded.add(initialLocale);
}

await i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: 'en',
  supportedLngs: supportedLocales,
  defaultNS: 'web',
  interpolation: { escapeValue: false },
});

export async function setLocale(next: string): Promise<void> {
  const target = resolveSupported(next);
  await ensureLocale(target);
  await i18n.changeLanguage(target);
}

export default i18n;
