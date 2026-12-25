import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation, GroupPage } from '../../../shared/schemas';
import { aiSettingsSchema, type AiSettings } from '../../../shared/schemas/ai';
import {
  aiExtensionStatusSchema, aiSkillImportPreviewSchema, aiSkillReviewResultSchema, aiSkillSettingSchema,
  type AiExtensionScope, type AiSkillSetting,
} from '../../../shared/schemas/ai-extensions';
import { action, ApiError, authorizedGroups, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';
import type { z } from 'zod';

type ImportMode = 'url' | 'paste' | 'file';
type ImportPreview = z.infer<typeof aiSkillImportPreviewSchema>;
type ReviewResult = z.infer<typeof aiSkillReviewResultSchema>;

function replaceSkill(items: AiSkillSetting[] | undefined, next: AiSkillSetting): AiSkillSetting[] {
  return items?.some(item => item.id === next.id)
    ? items.map(item => (item.id === next.id ? next : item))
    : [...(items ?? []), next];
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export function SkillPanel({
  settings, available, disabled, onDirty, onBusy, onReload, onActivate,
}: {
  settings: AiSettings;
  available: boolean;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onBusy(busy: boolean): void;
  onReload(): void;
  onActivate(next: AiSettings, autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [status, setStatus] = useState<z.infer<typeof aiExtensionStatusSchema>>();
  const [groups, setGroups] = useState<GroupPage['items']>([]);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [showImport, setShowImport] = useState(false);
  const [importMode, setImportMode] = useState<ImportMode>('url');
  const [urlInput, setUrlInput] = useState('');
  const [pasteInput, setPasteInput] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileBase64, setFileBase64] = useState('');
  const [preview, setPreview] = useState<{ data: ImportPreview; source: 'url' | 'paste' | 'file' }>();
  const [targetGroupId, setTargetGroupId] = useState('');
  const [pendingInstall, setPendingInstall] = useState<{
    confirmation: Confirmation;
    preview: ImportPreview;
    source: 'url' | 'paste' | 'file';
    scopes: AiExtensionScope[];
  }>();
  const [viewing, setViewing] = useState<ReviewResult>();
  const [deleting, setDeleting] = useState<AiSkillSetting>();
  const mounted = useRef(true);
  const sending = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { onDirty(showImport && Boolean(urlInput || pasteInput || fileBase64 || preview)); }, [showImport, urlInput, pasteInput, fileBase64, preview, onDirty]);
  useEffect(() => { onBusy(busy || Boolean(pendingInstall)); return () => { onBusy(false); }; }, [busy, pendingInstall, onBusy]);

  useEffect(() => {
    let active = true;
    setStatus(undefined);
    if (available) {
      void query<unknown>('/api/ai/admin/extensions/status').then(value => {
        const parsed = aiExtensionStatusSchema.safeParse(value);
        if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
        if (active) { setStatus(parsed.data); setError(undefined); }
      }).catch((failure: unknown) => { if (active) setError(errorCode(failure)); });
      void authorizedGroups().then(items => {
        if (active) setGroups(items);
      }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [available, version]);

  const locked = disabled || !available || !status || busy || Boolean(pendingInstall);
  const skills = settings.skills ?? [];

  function resolveScopes(): AiExtensionScope[] {
    const base = status?.defaultScope;
    if (!base) throw new ApiError('UNAVAILABLE');
    if (!targetGroupId) return [base];
    const gid = Number(targetGroupId);
    if (!Number.isSafeInteger(gid) || gid >= 0) return [base];
    return [base, { botId: base.botId, ownerId: base.ownerId, audience: { kind: 'group', chatId: gid } }];
  }

  async function runParseUrl(targetUrl: string) {
    if (sending.current || locked) return;
    const trimmed = targetUrl.trim();
    if (!trimmed) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const res = await action<unknown>('/api/ai/admin/extensions/skills/fetch-url', 'POST', { url: trimmed });
      if (res.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = aiSkillImportPreviewSchema.safeParse(res.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (mounted.current) setPreview({ data: parsed.data, source: 'url' });
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function runParseContent(filename: string, contentBase64: string, source: 'paste' | 'file') {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const res = await action<unknown>('/api/ai/admin/extensions/skills/unpack', 'POST', { filename, contentBase64 });
      if (res.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = aiSkillImportPreviewSchema.safeParse(res.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (mounted.current) setPreview({ data: parsed.data, source });
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function beginInstall(item: ImportPreview, source: 'url' | 'paste' | 'file', existingScopes?: AiExtensionScope[]) {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const scopes = existingScopes?.length ? existingScopes : resolveScopes();
      const body = { id: item.id, files: item.files, tools: item.declaredTools.filter(tool => /^[a-zA-Z0-9_.:-]{1,128}$/.test(tool)).slice(0, 64), scopes };
      const res = await action<unknown>('/api/ai/admin/extensions/skills/install', 'POST', body);
      if (res.status !== 'pending_confirmation') throw new ApiError('INVALID_OUTPUT');
      if (mounted.current) setPendingInstall({ confirmation: res.confirmation, preview: item, source, scopes });
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function confirmInstall() {
    if (!pendingInstall || sending.current) return;
    sending.current = true; setBusy(true); setError(undefined);
    const current = pendingInstall;
    try {
      const raw = await query<unknown>('/api/confirm', 'POST', { token: current.confirmation.token });
      const installed = aiSkillReviewResultSchema.parse(raw);
      const next = structuredClone(settings);
      next.skills = replaceSkill(next.skills, aiSkillSettingSchema.parse({
        id: installed.id,
        digest: installed.digest,
        scopes: installed.scopes,
        tools: installed.tools,
        enabled: true,
        description: installed.description,
        ...(current.preview.sourceUrl ? { sourceUrl: current.preview.sourceUrl } : {}),
        importSource: current.source,
      }));
      await onActivate(aiSettingsSchema.parse(next), true);
      if (mounted.current) {
        setPendingInstall(undefined);
        setPreview(undefined);
        setShowImport(false);
        setUrlInput(''); setPasteInput(''); setFileName(''); setFileBase64('');
        setNotice(t('ai.skills.imported'));
      }
    } catch (failure) {
      if (mounted.current) { setError(errorCode(failure)); setPendingInstall(undefined); }
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function toggleSkill(skill: AiSkillSetting) {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const next = structuredClone(settings);
      next.skills = replaceSkill(next.skills, { ...skill, enabled: !skill.enabled });
      await onActivate(aiSettingsSchema.parse(next));
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function removeSkill(skill: AiSkillSetting) {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const next = structuredClone(settings);
      next.skills = (next.skills ?? []).filter(item => item.id !== skill.id);
      await onActivate(aiSettingsSchema.parse(next), true);
      if (mounted.current) setDeleting(undefined);
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function inspectSkill(skill: AiSkillSetting) {
    if (sending.current || locked) return;
    captureScroll();
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const res = await action<unknown>('/api/ai/admin/extensions/skills/review', 'POST', { id: skill.id, digest: skill.digest });
      if (res.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = aiSkillReviewResultSchema.safeParse(res.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (mounted.current) setViewing(parsed.data);
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function updateFromUrl(skill: AiSkillSetting) {
    if (!skill.sourceUrl || sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const res = await action<unknown>('/api/ai/admin/extensions/skills/fetch-url', 'POST', { url: skill.sourceUrl });
      if (res.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = aiSkillImportPreviewSchema.safeParse(res.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      sending.current = false; if (mounted.current) setBusy(false);
      await beginInstall({ ...parsed.data, id: skill.id }, 'url', skill.scopes);
    } catch (failure) {
      if (mounted.current) setError(errorCode(failure));
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  function handleFileChange(file: File | undefined) {
    if (!file) return;
    if (file.size > 256 * 1024) { setError('CAPACITY'); return; }
    setError(undefined);
    setPreview(undefined);
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        setFileBase64(bytesToBase64(new Uint8Array(reader.result)));
      }
    };
    reader.readAsArrayBuffer(file);
  }

  const installDialog = pendingInstall && <ConfirmDialog title={t('ai.extensions.approveTitle')} danger busy={busy}
    onCancel={() => setPendingInstall(undefined)} onConfirm={() => { void confirmInstall(); }}>
    <p>{t('ai.extensions.installApproval')}</p>
    <p><strong>{pendingInstall.preview.id}</strong> — {pendingInstall.preview.description}</p>
    <p className="help">{t('ai.confirmHelp')}</p>
  </ConfirmDialog>;

  const subpageOpen = Boolean(viewing || showImport);
  const subpageOverlay = viewing ? (
    <section className="ai-panel" aria-label={viewing.id}>
      <SubpageHeader
        title={viewing.id}
        subtitle={viewing.description}
        onBack={() => setViewing(undefined)}
      />
      <article className="ai-card">
        <p className="help" style={{ marginBottom: 12 }}>
          {t('ai.skills.fileCount', { count: viewing.manifest.length })}: {viewing.manifest.map(f => f.path).join(', ')}
        </p>
        <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '.82rem', lineHeight: 1.55 }}>{viewing.body}</pre>
      </article>
    </section>
  ) : showImport ? (
    <section className="ai-panel" aria-label={t('ai.skills.importButton')}>
      <SubpageHeader
        title={t('ai.skills.importButton')}
        subtitle={t('ai.skills.subtitle')}
        disabled={busy || Boolean(pendingInstall)}
        onBack={() => { setShowImport(false); setPreview(undefined); setError(undefined); }}
      />
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}</TransientStatus>}
      <div className="ai-form-card">
        <div className="ai-tabs" role="tablist" style={{ marginBottom: 12 }}>
          {(['url', 'paste', 'file'] as const).map(mode => (
            <button key={mode} type="button" role="tab" aria-selected={importMode === mode}
              onClick={() => { setImportMode(mode); setPreview(undefined); setError(undefined); }}>
              {t(`ai.skills.modes.${mode}`)}
            </button>
          ))}
        </div>

        {importMode === 'url' && <div className="ai-form-grid">
          <div className="full">
            <label htmlFor="skill-import-url">{t('ai.skills.urlLabel')}</label>
            <input id="skill-import-url" type="url" value={urlInput} disabled={locked}
              placeholder="https://github.com/owner/repo/blob/main/my-skill/SKILL.md"
              onChange={e => { setUrlInput(e.target.value); setPreview(undefined); }} />
            <p className="help">{t('ai.skills.urlHelp')}</p>
          </div>
          <div className="full">
            <button type="button" className="primary" disabled={locked || !urlInput.trim()}
              onClick={() => { void runParseUrl(urlInput); }}>{t('ai.skills.parse')}</button>
          </div>
        </div>}

        {importMode === 'paste' && <div className="ai-form-grid">
          <div className="full">
            <label htmlFor="skill-import-md">{t('ai.skills.pasteLabel')}</label>
            <textarea id="skill-import-md" className="mono" rows={10} value={pasteInput} disabled={locked}
              placeholder={'---\nname: my-skill\ndescription: When and how to use this skill\n---\n\n# Instructions'}
              onChange={e => { setPasteInput(e.target.value); setPreview(undefined); }} />
          </div>
          <div className="full">
            <button type="button" className="primary" disabled={locked || !pasteInput.trim()}
              onClick={() => {
                const bytes = new TextEncoder().encode(pasteInput);
                void runParseContent('SKILL.md', bytesToBase64(bytes), 'paste');
              }}>{t('ai.skills.parse')}</button>
          </div>
        </div>}

        {importMode === 'file' && <div className="ai-form-grid">
          <div className="full">
            <label htmlFor="skill-import-file">{t('ai.skills.fileLabel')}</label>
            <input id="skill-import-file" type="file" accept=".md,.markdown,.skill,.zip,text/markdown,application/zip" disabled={locked}
              onChange={e => handleFileChange(e.target.files?.[0])} />
            <p className="help">{t('ai.skills.fileHelp')}</p>
          </div>
          {fileName && <div className="full">
            <button type="button" className="primary" disabled={locked || !fileBase64}
              onClick={() => { void runParseContent(fileName, fileBase64, 'file'); }}>
              {t('ai.skills.parse')} ({fileName})
            </button>
          </div>}
        </div>}

        {preview && <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
          <div className="ai-card-head">
            <div>
              <strong>{preview.data.id}</strong>
              <p className="help">{preview.data.description}</p>
            </div>
            <span className="ai-pill">{t('ai.skills.fileCount', { count: preview.data.files.length })}</span>
          </div>
          {groups.length > 0 && <div className="ai-form-grid" style={{ marginTop: 8, marginBottom: 8 }}>
            <div className="full">
              <label htmlFor="skill-scope-group">{t('ai.skills.extraGroupScope')}</label>
              <MiuixSelect id="skill-scope-group" value={targetGroupId} disabled={locked}
                options={[
                  { value: '', label: t('ai.skills.privateOnly') },
                  ...groups.map(g => ({ value: String(g.id), label: `${g.title || g.id} (${g.id})` })),
                ]}
                onChange={setTargetGroupId} />
            </div>
          </div>}
          <details style={{ marginBottom: 10 }}>
            <summary>{t('ai.skills.previewFiles')}</summary>
            {preview.data.files.map(file => <details key={file.path} style={{ marginTop: 6 }}>
              <summary><code>{file.path}</code></summary>
              <pre className="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '16rem', overflow: 'auto', fontSize: '.8rem' }}>{file.text}</pre>
            </details>)}
          </details>
          <button type="button" className="primary" disabled={locked} onClick={() => { void beginInstall(preview.data, preview.source); }}>
            {t('ai.skills.installAndEnable')}
          </button>
        </div>}
      </div>
    </section>
  ) : null;

  return <><SubpageStack open={subpageOpen} overlay={subpageOverlay}>
    <section className="ai-panel" aria-labelledby="ai-skills-heading">
    <div className="section-tools" style={{ flexWrap: 'wrap', alignItems: 'flex-start', marginBottom: 18 }}>
      <div>
        <h3 id="ai-skills-heading" style={{ margin: '0 0 4px' }}>{t('ai.skills.title')}</h3>
        <p className="help" style={{ margin: 0 }}>{t('ai.skills.subtitle')}</p>
      </div>
      <div className="ai-pill-row">
        <button type="button" className="primary" disabled={locked} onClick={() => {
          captureScroll(); setShowImport(true); setPreview(undefined); setError(undefined); setNotice(undefined);
        }}>{t('ai.skills.importButton')}</button>
      </div>
    </div>

    {!subpageOpen && error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
      action={!status && available ? <button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.retry')}</button> : undefined}>
      {t(`common:errors.${error}`)}
    </TransientStatus>}
    {!subpageOpen && notice && <TransientStatus>{notice}</TransientStatus>}
    {available && !status && !error && <p role="status" className="help">{t('state.loading')}</p>}

    <div className="ai-card-list">
      <article className="ai-card">
        <div className="ai-card-head">
          <div>
            <div className="ai-pill-row">
              <strong>skill-authoring</strong>
              <span className="ai-pill ok">{t('ai.skills.builtinBadge')}</span>
            </div>
            <p className="help">{t('ai.skills.builtinDesc')}</p>
          </div>
        </div>
      </article>

      {skills.map(skill => <article key={skill.id} className="ai-card">
        <div className="ai-card-head">
          <div>
            <div className="ai-pill-row">
              <strong>{skill.id}</strong>
              {skill.importSource && <span className="ai-pill">{t(`ai.skills.sources.${skill.importSource}`)}</span>}
            </div>
            {skill.description && <p className="help">{skill.description}</p>}
            {skill.sourceUrl && <p className="help mono" style={{ overflowWrap: 'anywhere', fontSize: '.78rem' }}>{skill.sourceUrl}</p>}
          </div>
          <input type="checkbox" aria-label={t('ai.fields.enabled')} checked={skill.enabled} disabled={locked} onChange={() => { void toggleSkill(skill); }} />
        </div>
        <div className="ai-overview-actions" style={{ marginTop: 12 }}>
          <button type="button" disabled={locked} onClick={() => { void inspectSkill(skill); }}>{t('ai.skills.view')}</button>
          {skill.sourceUrl && <button type="button" disabled={locked} onClick={() => { void updateFromUrl(skill); }}>{t('ai.skills.updateFromUrl')}</button>}
          {skill.sourceUrl && <button type="button" disabled={locked} onClick={() => {
            void navigator.clipboard.writeText(skill.sourceUrl!).then(() => setNotice(t('ai.skills.urlCopied'))).catch(() => undefined);
          }}>{t('ai.skills.copyUrl')}</button>}
          <button type="button" className="danger-text" disabled={locked} onClick={() => setDeleting(skill)}>{t('common:actions.delete')}</button>
        </div>
      </article>)}
    </div>

    {deleting && <ConfirmDialog title={t('ai.skills.deleteTitle')} danger busy={busy} confirm={t('common:actions.delete')}
      onCancel={() => setDeleting(undefined)} onConfirm={() => { void removeSkill(deleting); }}>
      <p>{t('ai.skills.deleteHelp', { id: deleting.id })}</p>
    </ConfirmDialog>}
    {!status && !available && <button type="button" onClick={onReload}>{t('state.reload')}</button>}
    </section>
  </SubpageStack>{installDialog}</>;
}
