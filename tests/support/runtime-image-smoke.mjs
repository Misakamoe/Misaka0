import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { Bot } from 'grammy';
import { createApplication } from './dist/src/app.js';
import { createInvocation } from './dist/src/actions.js';
import { LocalSandbox, verifyLocalSandboxBuildIdentity } from './dist/src/ai/local-sandbox.js';
import { confirmationSubjectSchema } from './dist/shared/schemas/index.js';
import { rssKeywordFiltersSchema } from './dist/shared/schemas/rss.js';
import { moderationSettingsSchema } from './dist/shared/schemas/moderation.js';
import { RSS_PHOTO_MAX_DIMENSION, RSS_PHOTO_MAX_INPUT_PIXELS, RSS_PHOTO_MAX_REPAIR_BYTES } from './dist/src/modules/rss-photo.js';
import { aiAnswerContent } from './dist/src/telegram/ai-rich.js';

assert.notEqual(process.getuid(), 0);
for (const path of ['/app/.env', '/app/legacy', '/app/tests', '/app/scripts', '/usr/bin/gcc', '/usr/bin/cc']) {
  await assert.rejects(access(path), { code: 'ENOENT' });
}
const manifestBytes = await readFile('/app/dist/sandbox/manifest.json');
const manifest = JSON.parse(manifestBytes.toString('utf8'));
assert.equal(manifest.available, true);
verifyLocalSandboxBuildIdentity(await readFile('/app/dist/sandbox/sandbox-runner'), manifestBytes);
for (const path of ['/app/dist', '/app/dist/sandbox', '/app/dist/sandbox/sandbox-runner', '/app/dist/src/ai/local-sandbox.js']) {
  const info = await stat(path); assert.equal(info.uid, 0); assert.equal(info.mode & 0o022, 0);
}
assert.equal(spawnSync('/usr/bin/ffmpeg', ['-version'], { env: {}, timeout: 5000, maxBuffer: 65536 }).status, 0);
assert.deepEqual(rssKeywordFiltersSchema.parse({ include: [' NASA '], exclude: ['advertisement'] }),
  { include: ['NASA'], exclude: ['advertisement'] });
assert.deepEqual(confirmationSubjectSchema.parse({ kind: 'rss', id: '3ab58ce2bce3', title: 'Offline feed' }),
  { kind: 'rss', id: '3ab58ce2bce3', title: 'Offline feed' });
assert.equal(RSS_PHOTO_MAX_INPUT_PIXELS, 20_000_000);
assert.equal(RSS_PHOTO_MAX_REPAIR_BYTES, 8 * 1024 * 1024);
assert.equal(RSS_PHOTO_MAX_DIMENSION, 1280);
const moderationDefaults = moderationSettingsSchema.parse({});
assert.equal(moderationDefaults.listening, false);
assert.equal(moderationDefaults.rules.enabled, false);
assert.equal(moderationDefaults.reports.enabled, false);
assert.equal(moderationDefaults.digest.enabled, false);
const richAnswer = aiAnswerContent('**Production parser**');
assert.equal(richAnswer.skip_entity_detection, true);
assert.ok(JSON.stringify(richAnswer).includes('"type":"bold"'));

const directory = await mkdtemp('/tmp/misaka-image-smoke-');
const token = '12345:OFFLINE_FIXTURE_NEVER_NETWORK';
const bot = new Bot(token, { client: { fetch: () => { throw new Error('NETWORK_FORBIDDEN'); } } });
const methods = new Set();
const sent = [];
const mutations = [];
const members = new Map([[10, 'member'], [20, 'left']]);
const kicked = Promise.withResolvers();
const approved = Promise.withResolvers();
const me = { id: 12345, is_bot: true, first_name: 'Offline fixture', username: 'offline_fixture_bot',
  can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, has_topics_enabled: false };
const runnerDone = Promise.withResolvers();
let running = false;
bot.api.config.use(async (_next, method, payload) => {
  methods.add(method);
  if (method === 'getChat') return { ok: true, result: { id: payload.chat_id, type: 'supergroup', title: 'Offline group', accent_color_id: 1,
    permissions: { can_send_messages: true, can_send_photos: true } } };
  if (method === 'getChatMember') return { ok: true, result: {
    status: payload.user_id === me.id ? 'administrator' : members.get(payload.user_id) ?? 'member',
    user: payload.user_id === me.id ? me : { id: payload.user_id, is_bot: false, first_name: 'Offline member' },
    is_anonymous: false, can_manage_chat: true, can_delete_messages: true, can_restrict_members: true,
    can_invite_users: true, can_pin_messages: true, can_change_info: true,
  } };
  if (method === 'sendRichMessage' || method === 'sendMessage') {
    sent.push(globalThis.structuredClone(payload));
    return { ok: true, result: { message_id: sent.length, date: Math.floor(Date.now() / 1000), from: me,
      chat: payload.chat_id < 0 ? { id: payload.chat_id, type: 'supergroup', title: 'Offline group' }
        : { id: payload.chat_id, type: 'private', first_name: 'Offline owner' } } };
  }
  if (['deleteMessage', 'unbanChatMember', 'approveChatJoinRequest'].includes(method)) mutations.push({ method, ...payload });
  if (method === 'unbanChatMember') { members.set(payload.user_id, 'left'); kicked.resolve(); }
  if (method === 'approveChatJoinRequest') { members.set(payload.user_id, 'member'); approved.resolve(); }
  return { ok: true, result: method === 'getMe' ? me : true };
});
async function within(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SMOKE_TIMEOUT')), 10000); })]); }
  finally { clearTimeout(timer); }
}
async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error('SMOKE_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function plain(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plain).join('');
  return value && typeof value === 'object' && 'text' in value ? plain(value.text) : '';
}
function buttons(value) {
  if (!value || typeof value !== 'object') return [];
  if ('callback_data' in value) return [value];
  return Object.values(value).flatMap(buttons);
}
const app = createApplication({ botToken: token, adminIds: [1], dataDir: directory, logLevel: 'silent',
  pollingTimeout: 1, requestTimeout: 5, dropPendingUpdates: false,
  web: { enabled: true, host: '127.0.0.1', port: 8080, publicBaseUrl: 'https://127.0.0.1:8080' },
  providers: { openMeteo: false } }, {
  bot, runnerFactory: () => {
    running = true;
    return { start() { running = true; }, async stop() { running = false; runnerDone.resolve(); },
      size: () => 0, isRunning: () => running, task: () => runnerDone.promise };
  },
});
try {
  await app.start();
  const context = createInvocation({ botId: 12345, actorId: 1, source: 'telegram', chat: { id: 1, type: 'private' }, language: 'en' });
  const result = await app.executor.execute(context, 'core.status', {});
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.http, 'running');
  assert.equal(result.data.resources.cgroup.memoryLimitBytes, 268435456);
  assert.equal(result.data.resources.cgroup.cpuQuotaCores, 1);
  const modules = await app.executor.execute(context, 'modules.list', {});
  assert.equal(modules.status, 'succeeded');
  assert.deepEqual(modules.data.map(item => item.id), ['alias', 'rss', 'rate', 'weather', 'sticker', 'subconv', 'relay', 'moderation', 'shuo', 'remind', 'emby', 'sauce']);
  assert.throws(() => createInvocation({ botId: 12345, actorId: 12345, source: 'policy', chat: { id: -100, type: 'supergroup' }, language: 'en' }));
  const relay = await app.executor.execute(context, 'relay.settings.get', {});
  assert.equal(relay.status, 'succeeded');
  assert.deepEqual(relay.data, { enabled: false, ownerBound: false, revision: 0 });
  const shuo = await app.executor.execute(context, 'shuo.status', {});
  assert.equal(shuo.status, 'succeeded');
  assert.equal(shuo.data.enabled, false);
  assert.equal(shuo.data.credentialReady, false);
  assert.deepEqual(shuo.data.operations, []);
  const ai = await app.executor.execute(context, 'ai.admin.get', {});
  assert.equal(ai.status, 'succeeded');
  assert.equal(ai.data.status.available, true);
  assert.equal(ai.data.settings.enabled, false);
  const keyInfo = await stat(`${directory}/ai-master.key`);
  assert.equal(keyInfo.size, 32); assert.equal(keyInfo.mode & 0o777, 0o600);
  const methodsResponse = await globalThis.fetch('http://127.0.0.1:8080/auth/methods', { signal: globalThis.AbortSignal.timeout(5000) });
  assert.equal(methodsResponse.status, 200);
  assert.deepEqual(await methodsResponse.json(), { oidc: false, miniapp: true });
  const chat = { id: 1, type: 'private', first_name: 'Offline owner' };
  const date = Math.floor(Date.now() / 1000);
  await bot.handleUpdate({ update_id: 100, message: { message_id: 100, date, chat,
    from: { id: 1, is_bot: false, first_name: 'Offline owner', language_code: 'en' }, text: '/id',
    reply_to_message: { message_id: 99, date, chat, from: me, text: 'Previous bot message' } } });
  const identity = sent.at(-1)?.rich_message;
  assert.equal(identity?.skip_entity_detection, true);
  assert.ok(JSON.stringify(identity).includes('"type":"code","text":"12345"'));
  assert.equal(JSON.stringify(identity).includes('"copy_text"'), false);
  assert.equal(JSON.stringify(identity).includes('"type":"button"'), false);
  async function execute(actor, id, input) {
    const result = await app.executor.execute(actor, id, input);
    const completed = result.status === 'pending_confirmation' ? await app.executor.confirm(actor, result.confirmation.token) : result;
    assert.equal(completed.status, 'succeeded', `${id}: ${JSON.stringify(completed)}`);
    return completed.data;
  }
  await execute(context, 'groups.authorize', { chatId: -100, revision: 0 });
  const groupContext = createInvocation({ botId: me.id, actorId: 1, source: 'telegram', language: 'en', chat: { id: -100, type: 'supergroup' } });
  const unissuedPolicy = await app.executor.execute(groupContext, 'moderation.policy.apply', { id: 'unissued' });
  assert.equal(unissuedPolicy.status, 'rejected');
  assert.equal(unissuedPolicy.error.code, 'FORBIDDEN');
  const snapshot = await execute(groupContext, 'moderation.settings.get', {});
  assert.equal(snapshot.settings.listening, false);
  assert.equal(snapshot.settings.reports.enabled, false);
  assert.equal(snapshot.settings.digest.enabled, false);
  const settings = globalThis.structuredClone(snapshot.settings);
  settings.listening = true; settings.language = 'en';
  settings.rules.enabled = true; settings.rules.blockedDomains = ['ads.invalid'];
  settings.verification.enabled = true;
  await execute(groupContext, 'moderation.settings.update', { revision: snapshot.revision, settings });
  const group = { id: -100, type: 'supergroup', title: 'Offline group' };
  const advertisement = 'https://ads.invalid';
  await bot.handleUpdate({ update_id: 200, message: { message_id: 200, date, chat: group,
    from: { id: 10, is_bot: false, first_name: 'Offline member', language_code: 'en' }, text: advertisement,
    entities: [{ type: 'url', offset: 0, length: advertisement.length }] } });
  await within(kicked.promise);
  const deletionIndex = mutations.findIndex(item => item.method === 'deleteMessage' && item.chat_id === -100 && item.message_id === 200);
  const kickIndex = mutations.findIndex(item => item.method === 'unbanChatMember' && item.chat_id === -100 && item.user_id === 10);
  assert.ok(deletionIndex >= 0 && deletionIndex < kickIndex);
  assert.equal(mutations[kickIndex].only_if_banned, false);
  await bot.handleUpdate({ update_id: 300, chat_join_request: { chat: group,
    from: { id: 20, is_bot: false, first_name: 'Offline applicant' }, user_chat_id: 200020, date } });
  await until(async () => {
    const state = JSON.parse(await readFile(`${directory}/moderation.json`, 'utf8'));
    return state.challenges.some(item => item.userId === 20 && item.phase === 'delivered' && item.messageId !== undefined);
  });
  const challengeIndex = sent.findIndex(item => item.chat_id === 200020 && JSON.stringify(item.rich_message).includes('mk:mv:'));
  assert.ok(challengeIndex >= 0);
  const challenge = sent[challengeIndex].rich_message;
  const question = JSON.stringify(challenge).match(/(\d+) \+ (\d+)/);
  assert.ok(question);
  const answer = buttons(challenge).find(button => plain(button.text) === String(Number(question[1]) + Number(question[2])));
  assert.ok(answer);
  await bot.handleUpdate({ update_id: 301, callback_query: { id: 'offline-verification', chat_instance: 'offline', data: answer.callback_data,
    from: { id: 20, is_bot: false, first_name: 'Offline applicant', language_code: 'en' }, message: {
      message_id: challengeIndex + 1, date, from: me, rich_message: challenge,
      chat: { id: 200020, type: 'private', first_name: 'Offline applicant' },
    } } });
  await within(approved.promise);
  assert.deepEqual(mutations.filter(item => item.method === 'approveChatJoinRequest').map(item => [item.chat_id, item.user_id]), [[-100, 20]]);
  assert.equal(methods.has('getUpdates'), false);
  const local = await new LocalSandbox().probe();
  console.log(JSON.stringify({ runtimeStarted: true, pollingIsMocked: true, networkDisabled: true,
    automaticAiStorageVerified: true, miniAppWithoutOidcVerified: true,
    nativeModulesVerified: modules.data.length, relayDisabledByDefault: true, moderationDisabledByDefault: true, shuoDisabledByDefault: true, keywordFiltersVerified: true,
    moderationRuleEnforcementVerified: true, privateJoinVerificationVerified: true,
    authoritativeApprovalSubjectVerified: true, copyableReplyIdentityVerified: true, productionRichTextParserVerified: true,
    boundedRssPreviewPixels: RSS_PHOTO_MAX_INPUT_PIXELS,
    compiledBundleVerified: true, uid: process.getuid(), process: result.data.resources.process,
    cgroup: result.data.resources.cgroup, localQualification: local }, null, 2));
} finally { await app.stop(); await rm(directory, { recursive: true, force: true }); }
