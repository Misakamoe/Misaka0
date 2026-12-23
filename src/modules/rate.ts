import { z } from 'zod';
import { revisionSchema } from '../../shared/schemas/index.js';
import { providerApiKeySchema, rateProviderUpdateSchema, type RateCurrencies, type RateInput, type RateProviderConfig, type RateProviderUpdate, type RateResult } from '../../shared/schemas/rate.js';
import { AppError, throwIfAborted } from '../errors.js';
import { detectHardwareProfile } from '../resources.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import type { CurrencyCatalog, CurrencyDefinition, CurrencyParse } from './currency.js';
import { cancellable, createProviderJson, list, number, object, ProviderError, string, type ProviderJson } from './provider-http.js';

export { rateMetadata } from './metadata.js';
export { registerRateActions } from './module-actions.js';
const codeSchema = z.string().regex(/^[A-Z]{3}$/);
const fiatSchema = z.strictObject({ codes: z.array(z.tuple([codeSchema, z.string().max(160)])).max(400), rates: z.record(codeSchema, z.number().positive().max(1e15)), updatedAt: z.number().nonnegative(), nextAt: z.number().nonnegative() });
const coinSchema = z.strictObject({ usd: z.number().min(1e-18).max(1e15), updatedAt: z.number().nonnegative(), fetchedAt: z.number().nonnegative() });
const providerConfigFileSchema = z.strictObject({
  exchangeRateKey: providerApiKeySchema.optional(),
  coinGeckoKey: providerApiKeySchema.optional(),
});
const fileSchema = z.strictObject({ schema_version: z.literal(1), revision: revisionSchema, fiat: fiatSchema.nullable(), crypto: z.record(z.string(), coinSchema), providerConfig: providerConfigFileSchema.optional() });
export interface RateOptions { key?: string; coinGeckoKey?: string; json?: ProviderJson; now?: () => number; logger?: { warn(obj: Record<string, unknown>): void } }
export class RateService {
  private readonly file: JsonDocument<z.infer<typeof fileSchema>>;
  private readonly json: ProviderJson;
  private readonly now: () => number;
  private readonly abort = new AbortController();
  private fiatTask?: Promise<void>;
  private readonly cryptoTasks = new Map<string, Promise<void>>();
  private fiatRetryAt = 0;
  private readonly cryptoRetries = new Map<string, { at: number; error: ProviderError }>();
  private fiatError: ProviderError = new ProviderError('NETWORK');
  private catalogValue?: CurrencyCatalog;
  private catalogCodes?: readonly (readonly [string, string])[];
  private catalogDate?: string;
  private catalogIdleTimer?: ReturnType<typeof setTimeout>;
  private runtimeTask?: Promise<typeof import('./rate-runtime.js')>;
  constructor(storage: JsonStorage, private readonly options: RateOptions = {}) {
    this.file = new JsonDocument(storage, 'rates.json', fileSchema);
    this.json = options.json ?? createProviderJson(['v6.exchangerate-api.com', 'open.er-api.com', 'api.coingecko.com']);
    this.now = options.now ?? Date.now;
  }
  async initialize(): Promise<void> { await this.file.load({ schema_version: 1, revision: 0, fiat: null, crypto: {} }); }
  snapshot() { return this.file.snapshot(); }
  private effectiveKey(): string | undefined { return this.snapshot().providerConfig?.exchangeRateKey || this.options.key; }
  private effectiveCoinGeckoKey(): string | undefined { return this.snapshot().providerConfig?.coinGeckoKey || this.options.coinGeckoKey; }
  getProviderConfig(): RateProviderConfig {
    const state = this.snapshot();
    const saved = Boolean(state.providerConfig?.exchangeRateKey);
    const env = Boolean(this.options.key);
    const cgSaved = Boolean(state.providerConfig?.coinGeckoKey);
    const cgEnv = Boolean(this.options.coinGeckoKey);
    return {
      revision: state.revision,
      exchangeRateConfigured: saved || env,
      exchangeRateSource: saved ? 'saved' : env ? 'env' : 'none',
      coinGeckoConfigured: cgSaved || cgEnv,
      coinGeckoSource: cgSaved ? 'saved' : cgEnv ? 'env' : 'none',
    };
  }
  async setProviderConfig(input: RateProviderUpdate, signal: AbortSignal): Promise<RateProviderConfig> {
    const parsed = rateProviderUpdateSchema.parse(input);
    await this.file.update(state => {
      if (state.revision !== parsed.revision) throw new AppError('CONFLICT');
      const next = { ...(state.providerConfig ?? {}) };
      if (parsed.exchangeRateKey === null) delete next.exchangeRateKey;
      else if (parsed.exchangeRateKey !== undefined) next.exchangeRateKey = parsed.exchangeRateKey;
      if (parsed.coinGeckoKey === null) delete next.coinGeckoKey;
      else if (parsed.coinGeckoKey !== undefined) next.coinGeckoKey = parsed.coinGeckoKey;
      if (Object.keys(next).length) state.providerConfig = next;
      else delete state.providerConfig;
    }, { signal });
    if (parsed.exchangeRateKey !== undefined) this.fiatRetryAt = 0;
    if (parsed.coinGeckoKey !== undefined) this.cryptoRetries.clear();
    return this.getProviderConfig();
  }
  private runtime() { return this.runtimeTask ??= import('./rate-runtime.js'); }
  private async catalog(): Promise<CurrencyCatalog> {
    const { CurrencyCatalog, englishCurrencyNames } = await this.runtime();
    throwIfAborted(this.abort.signal);
    const codes = this.snapshot().fiat?.codes;
    const date = new Date(this.now()).toISOString().slice(0, 10);
    if (!this.catalogValue || this.catalogDate !== date || codes?.length !== this.catalogCodes?.length
      || codes?.some(([code, name], index) => code !== this.catalogCodes?.[index]?.[0] || name !== this.catalogCodes?.[index]?.[1])) {
      this.catalogValue = new CurrencyCatalog(codes ?? Intl.supportedValuesOf('currency').map(code => [code, englishCurrencyNames.of(code)!] as const), this.now());
      this.catalogCodes = codes;
      this.catalogDate = date;
    }
    if (detectHardwareProfile().constrained) {
      if (this.catalogIdleTimer) clearTimeout(this.catalogIdleTimer);
      this.catalogIdleTimer = setTimeout(() => {
        this.catalogIdleTimer = undefined;
        this.catalogValue = undefined;
        this.catalogCodes = undefined;
      }, 5 * 60_000);
      this.catalogIdleTimer.unref();
    }
    return this.catalogValue;
  }
  private async refreshFiat(signal: AbortSignal): Promise<void> {
    const cached = this.snapshot().fiat;
    if (cached && this.now() < cached.nextAt) return;
    const key = this.effectiveKey();
    if (this.now() < this.fiatRetryAt) throw this.fiatError;
    const parseFiatPayload = async (data: Record<string, unknown>, ratesField: 'conversion_rates' | 'rates', declared: Map<string, string>) => {
      if (data.result !== 'success') {
        const error = string(data['error-type']);
        throw new ProviderError(error === 'quota-reached' ? 'QUOTA' : ['invalid-key', 'inactive-account'].includes(error) ? 'AUTH' : 'INVALID_RESPONSE');
      }
      const rates = object(data[ratesField]);
      const last = number(data.time_last_update_unix); const next = number(data.time_next_update_unix);
      if (data.base_code !== 'USD' || rates.USD !== 1 || !last || !next || next <= last || last * 1000 > this.now() + 600_000) throw new ProviderError('INVALID_RESPONSE');
      const { englishCurrencyNames: english } = await this.runtime();
      throwIfAborted(this.abort.signal);
      const fiat = fiatSchema.safeParse({
        rates,
        updatedAt: last * 1000,
        nextAt: Math.min(next * 1000, this.now() + 86_400_000),
        codes: Object.keys(rates).map(code => [code, declared.get(code) || (/^[A-Z]{3}$/.test(code) ? english.of(code) : '') || code]),
      });
      if (!fiat.success) throw new ProviderError('INVALID_RESPONSE');
      return fiat.data;
    };
    const fetchOpenFiat = async () => {
      const data = object(await this.json(new URL('https://open.er-api.com/v6/latest/USD'), this.abort.signal));
      const declared = new Map((cached?.codes ?? []).map(([code, name]) => [code, name]));
      return parseFiatPayload(data, 'rates', declared);
    };
    const fetchKeyedFiat = async (apiKey: string) => {
      const root = `https://v6.exchangerate-api.com/v6/${encodeURIComponent(apiKey)}`;
      const [rawCodes, rawRates] = await Promise.all([
        cached ? Promise.resolve({ result: 'success', supported_codes: cached.codes }) : this.json(new URL(`${root}/codes`), this.abort.signal),
        this.json(new URL(`${root}/latest/USD`), this.abort.signal),
      ]);
      const codes = object(rawCodes); const data = object(rawRates);
      if (codes.result !== 'success') {
        const error = string(codes['error-type']);
        throw new ProviderError(error === 'quota-reached' ? 'QUOTA' : ['invalid-key', 'inactive-account'].includes(error) ? 'AUTH' : 'INVALID_RESPONSE');
      }
      const declared = new Map(list(codes.supported_codes).filter(Array.isArray).map(row => [string(row[0]), string(row[1])]));
      return parseFiatPayload(data, 'conversion_rates', declared);
    };
    if (!this.fiatTask) this.fiatTask = (async () => {
      let fiat: z.infer<typeof fiatSchema>;
      if (key) {
        try {
          fiat = await fetchKeyedFiat(key);
        } catch (primaryError) {
          throwIfAborted(this.abort.signal);
          this.options.logger?.warn({
            event: 'rate.fallback',
            component: 'rate',
            module: 'rate',
            stage: 'fiat_open_fallback',
            code: primaryError instanceof ProviderError ? primaryError.code : 'NETWORK',
          });
          try {
            fiat = await fetchOpenFiat();
          } catch {
            throw primaryError;
          }
        }
      } else {
        fiat = await fetchOpenFiat();
      }
      await this.file.update(state => { state.fiat = fiat; }, { signal: this.abort.signal });
      this.fiatRetryAt = 0;
    })().catch(error => {
      this.fiatError = error instanceof ProviderError ? error : new ProviderError('NETWORK');
      this.fiatRetryAt = this.now() + Math.max(60_000, this.fiatError.retryAfterMs ?? 0);
      throw error;
    }).finally(() => { this.fiatTask = undefined; });
    await cancellable(this.fiatTask, signal);
  }
  private async coins(currencies: CurrencyDefinition[], signal: AbortSignal): Promise<void> {
    const state = this.snapshot();
    const tasks = new Set<Promise<void>>();
    const missing = currencies.filter(currency => {
      if (currency.kind !== 'crypto') return false;
      const cached = state.crypto[currency.code];
      if (cached && this.now() - cached.fetchedAt < 300_000) return false;
      const retry = this.cryptoRetries.get(currency.code);
      if (retry && this.now() < retry.at) throw retry.error;
      const active = this.cryptoTasks.get(currency.code);
      if (active) tasks.add(active);
      return !active;
    });
    if (missing.length) {
      const task = (async () => {
        const url = new URL('https://api.coingecko.com/api/v3/simple/price');
        url.searchParams.set('ids', [...new Set(missing.map(currency => currency.coinId!))].join(','));
        url.searchParams.set('vs_currencies', 'usd'); url.searchParams.set('include_last_updated_at', 'true');
        const cgKey = this.effectiveCoinGeckoKey();
        const data = object(await this.json(url, this.abort.signal, cgKey ? { 'x-cg-demo-api-key': cgKey } : undefined));
        const valid: (readonly [string, z.infer<typeof coinSchema>])[] = [];
        const failedCodes: string[] = [];
        for (const currency of missing) {
          const price = object(data[currency.coinId!]); const usd = number(price.usd); const updated = number(price.last_updated_at);
          if (!usd || usd < 0 || !updated || updated * 1000 > this.now() + 600_000 || this.now() - updated * 1000 > 86_400_000) {
            failedCodes.push(currency.code);
          } else {
            valid.push([currency.code, coinSchema.parse({ usd, updatedAt: updated * 1000, fetchedAt: this.now() })]);
          }
        }
        if (valid.length) {
          await this.file.update(candidate => { for (const [code, value] of valid) candidate.crypto[code] = value; }, { signal: this.abort.signal });
        }
        if (failedCodes.length) {
          const notFound = new ProviderError('NOT_FOUND');
          const at = this.now() + 60_000;
          for (const code of failedCodes) this.cryptoRetries.set(code, { at, error: notFound });
          throw notFound;
        }
      })().catch(error => {
        if (!(error instanceof ProviderError && error.code === 'NOT_FOUND')) {
          const failure = error instanceof ProviderError ? error : new ProviderError('NETWORK');
          const at = this.now() + Math.max(60_000, failure.retryAfterMs ?? 0);
          for (const { code } of missing) this.cryptoRetries.set(code, { at, error: failure });
        }
        throw error;
      }).finally(() => { for (const { code } of missing) this.cryptoTasks.delete(code); });
      for (const { code } of missing) this.cryptoTasks.set(code, task);
      tasks.add(task);
    }
    if (tasks.size) await cancellable(Promise.all(tasks), signal);
  }
  async currencies(page: number, signal: AbortSignal): Promise<RateCurrencies> {
    throwIfAborted(signal); throwIfAborted(this.abort.signal);
    try { await this.refreshFiat(signal); } catch (error) { throwIfAborted(signal); if (!this.snapshot().fiat) throw await this.safe(error); }
    const entries = (await this.catalog()).list();
    throwIfAborted(signal); throwIfAborted(this.abort.signal);
    const selected = Math.max(0, Math.min(page, Math.ceil(entries.length / 10) - 1));
    return { items: [...entries.slice(selected * 10, selected * 10 + 10)], total: entries.length, page: selected, pageSize: 10 };
  }
  private async safe(error: unknown): Promise<AppError> {
    if (error instanceof AppError) return error;
    if (this.runtimeTask) {
      const runtime = await this.runtimeTask.catch(() => undefined);
      if (runtime && error instanceof runtime.CurrencyParseError) return new AppError('INVALID_INPUT', [`rate.${error.code}`]);
    }
    return new AppError('UNAVAILABLE', [`provider.${error instanceof ProviderError ? error.code : 'NETWORK'}`]);
  }
  async convert(input: RateInput, signal: AbortSignal): Promise<RateResult> {
    throwIfAborted(signal); throwIfAborted(this.abort.signal);
    try {
      const { CurrencyParseError, parseAmount, Money } = await this.runtime();
      throwIfAborted(signal); throwIfAborted(this.abort.signal);
      const parseWith = (catalog: CurrencyCatalog): CurrencyParse => {
        if (input.query) return catalog.parse(input.query);
        const from = catalog.resolve(input.from!); const to = catalog.resolve(input.to!);
        if (!from.length || !to.length) throw new CurrencyParseError('CURRENCY');
        const amount = parseAmount(input.amount ?? '1');
        return from.length === 1 && to.length === 1 ? { kind: 'conversion', amount, from: from[0]!.code, to: to[0]!.code }
          : { kind: 'ambiguous', amount, from: from.map(item => item.code), to: to.map(item => item.code) };
      };
      let fiatFailure: unknown;
      let fiatRefreshed = false;
      const ensureFiat = async () => {
        if (fiatRefreshed) return;
        fiatRefreshed = true;
        try { await this.refreshFiat(signal); } catch (error) { throwIfAborted(signal); fiatFailure = error; }
      };
      let catalog = await this.catalog();
      let parsed: CurrencyParse;
      try {
        parsed = parseWith(catalog);
      } catch (error) {
        if (error instanceof CurrencyParseError && error.code === 'CURRENCY' && !this.snapshot().fiat) {
          await ensureFiat();
          catalog = await this.catalog();
          parsed = parseWith(catalog);
        } else throw error;
      }
      const definitions = catalog.list();
      const definition = (code: string) => definitions.find(item => item.code === code)!;
      if (parsed.kind === 'ambiguous') return { kind: 'ambiguous', amount: parsed.amount, from: parsed.from.map(definition), to: parsed.to.map(definition) };
      const from = definition(parsed.from); const to = definition(parsed.to);
      const needsFiat = [from, to].some(currency => currency.kind === 'fiat' && currency.code !== 'USD');
      if (needsFiat) await ensureFiat();
      const fiat = this.snapshot().fiat;
      if (needsFiat && (!fiat || this.now() - fiat.updatedAt > 7 * 86_400_000)) throw fiatFailure ?? new ProviderError('NETWORK');
      await this.coins([from, to], signal);
      const state = this.snapshot();
      const usdValue = (currency: CurrencyDefinition) => {
        if (currency.kind === 'crypto') return new Money(state.crypto[currency.code]!.usd);
        if (currency.code === 'USD') return new Money(1);
        const perUsd = fiat!.rates[currency.code];
        if (!perUsd) throw new CurrencyParseError('CURRENCY');
        return new Money(1).div(perUsd);
      };
      const rate = usdValue(from).div(usdValue(to));
      throwIfAborted(signal);
      const sources: Extract<RateResult, { kind: 'converted' }>['sources'] = [];
      if (needsFiat) sources.push({ name: 'ExchangeRate-API', updatedAt: new Date(fiat!.updatedAt).toISOString(), url: 'https://www.exchangerate-api.com' });
      if ([from, to].some(currency => currency.kind === 'crypto')) sources.push({ name: 'CoinGecko', updatedAt: new Date(Math.min(...[from, to].filter(item => item.kind === 'crypto').map(item => state.crypto[item.code]!.updatedAt))).toISOString(), url: 'https://www.coingecko.com' });
      return { kind: 'converted', amount: parsed.amount, from, to, result: new Money(parsed.amount).mul(rate).toSignificantDigits(24).toFixed(),
        unitRate: rate.toSignificantDigits(18).toFixed(), stale: Boolean(needsFiat && fiat && this.now() >= fiat.nextAt), sources };
    } catch (error) { throwIfAborted(signal); throw await this.safe(error); }
  }
  async stop(): Promise<void> {
    this.abort.abort();
    if (this.catalogIdleTimer) { clearTimeout(this.catalogIdleTimer); this.catalogIdleTimer = undefined; }
    await Promise.allSettled([this.fiatTask, ...this.cryptoTasks.values(), this.runtimeTask]);
    this.catalogValue = undefined;
    this.catalogCodes = undefined;
  }
}
