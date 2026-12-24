import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { aiProtocolSchema, type AiProtocol } from '../../shared/schemas/ai';
import { aiPersonalSetupSchema, type AiPersonalSetup } from '../../shared/schemas/ai-admin';
import { MiuixSelect } from './MiuixSelect';
import { TransientStatus } from './TransientStatus';

const services = {
  openai: { protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1' },
  google: { protocol: 'google-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  deepseek: { protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com/v1' },
  custom: { protocol: 'openai-chat-completions', baseUrl: '' },
} as const;

export function AiSetupForm({ revision, disabled, clearSensitive, onDirty, onSave }: {
  revision: number; disabled: boolean; clearSensitive: boolean;
  onDirty(dirty: boolean): void; onSave(input: AiPersonalSetup): Promise<void>;
}) {
  const { t } = useTranslation();
  const [service, setService] = useState<keyof typeof services>('openai');
  const [protocol, setProtocol] = useState<AiProtocol>(services.openai.protocol);
  const [baseUrl, setBaseUrl] = useState<string>(services.openai.baseUrl);
  const [modelsByService, setModelsByService] = useState<Partial<Record<keyof typeof services, string>>>({});
  const model = modelsByService[service] ?? '';
  const setModel = (value: string) => setModelsByService(current => ({ ...current, [service]: value }));
  const [secretDirty, setSecretDirty] = useState(false);
  const [invalid, setInvalid] = useState<string[]>([]);
  const secret = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const dirty = Boolean(model || secretDirty || service !== 'openai'
    || protocol !== services.openai.protocol || baseUrl !== services.openai.baseUrl);

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => {
    if (clearSensitive) { if (secret.current) secret.current.value = ''; setSecretDirty(false); }
  }, [clearSensitive]);
  useEffect(() => {
    const input = secret.current;
    const clear = () => { if (input) input.value = ''; setSecretDirty(false); };
    window.addEventListener('pagehide', clear);
    return () => { if (input) input.value = ''; window.removeEventListener('pagehide', clear); };
  }, []);

  function choose(value: keyof typeof services) {
    setService(value); setProtocol(services[value].protocol); setBaseUrl(services[value].baseUrl);
    if (secret.current) secret.current.value = '';
    setSecretDirty(false); setInvalid([]);
  }
  return <section aria-labelledby="ai-setup-title">
    <h2 id="ai-setup-title">{t('ai.setup.title')}</h2><p className="help">{t('ai.setup.help')}</p>
    <form noValidate autoComplete="off" onSubmit={event => {
      event.preventDefault();
      if (disabled || sending.current) return;
      const apiKey = secret.current?.value ?? '';
      if (secret.current) secret.current.value = '';
      setSecretDirty(false);
      const parsed = aiPersonalSetupSchema.safeParse({ revision, protocol, baseUrl, model, apiKey });
      if (!parsed.success) { setInvalid([...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? 'model')))]); return; }
      setInvalid([]); sending.current = true;
      void onSave(parsed.data).catch(() => {}).finally(() => { sending.current = false; });
    }}>
      <fieldset disabled={disabled}>
        <div className="schema-field"><label htmlFor="ai-setup-service">{t('ai.setup.service')}</label>
          <MiuixSelect id="ai-setup-service" value={service} disabled={disabled}
            options={(Object.keys(services) as (keyof typeof services)[]).map(value => ({ value, label: t(`ai.setup.services.${value}`) }))}
            onChange={next => choose(next as keyof typeof services)} /></div>
        <p className="help">{t('ai.setup.destination')} <code style={{ overflowWrap: 'anywhere' }}>{baseUrl || t('state.noValue')}</code></p>
        <details open={service === 'custom' ? true : undefined}><summary>{t('ai.setup.customize')}</summary>
          <div className="schema-field"><label htmlFor="ai-setup-protocol">{t('ai.fields.protocol')}</label>
            <MiuixSelect id="ai-setup-protocol" value={protocol} disabled={disabled}
              options={aiProtocolSchema.options.map(value => ({ value, label: t(`ai.protocols.${value}`) }))}
              onChange={next => { setProtocol(next as AiProtocol); setInvalid([]); }} /></div>
          <div className="schema-field"><label htmlFor="ai-setup-url">{t('ai.fields.baseUrl')}</label><input id="ai-setup-url" type="url" value={baseUrl} maxLength={2048} onChange={event => { setBaseUrl(event.target.value); setInvalid([]); }} /></div>
        </details>
        <div className="schema-field">
          <label className="field-label-row" htmlFor="ai-setup-key">
            <span>{t('ai.setup.apiKey')}</span>
            <span className="state-badge">{t('moduleConfig.providerSource.none')}</span>
          </label>
          <input ref={secret} id="ai-setup-key" type="password" maxLength={16_384} autoComplete="new-password" placeholder={t('ai.providers.keyPlaceholder')} onChange={event => { setSecretDirty(Boolean(event.target.value)); setInvalid([]); }} />
        </div>
        <div className="schema-field"><label htmlFor="ai-setup-model">{t('ai.setup.model')}</label><input id="ai-setup-model" value={model} maxLength={256} onChange={event => { setModel(event.target.value); setInvalid([]); }} /><p className="help">{t('ai.setup.modelHelp')}</p></div>
        <p className="help">{t('ai.setup.consent')}</p>
        {invalid.length > 0 && <TransientStatus variant="error" onDismiss={() => setInvalid([])}>{t('state.validation')} {invalid.map(field => t(`ai.setup.validation.${field}`, { defaultValue: t('state.fieldError') })).join(', ')}</TransientStatus>}
        <div className="button-row"><button type="button" disabled={!dirty} onClick={() => { choose('openai'); setModelsByService({}); }}>{t('ai.setup.reset')}</button><button type="submit" className="primary" disabled={!model || !secretDirty || !baseUrl}>{t('ai.setup.save')}</button></div>
      </fieldset>
    </form>
  </section>;
}
