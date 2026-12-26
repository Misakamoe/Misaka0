import type { BotCommand } from 'grammy/types';
import type { Locale } from '../../shared/schemas/index.js';
import { translator } from '../i18n.js';

export const commands = [
  { name: 'start', admin: false, private: false },
  { name: 'help', admin: false, private: false, menu: true },
  { name: 'id', admin: false, private: false },
  { name: 'commands', admin: false, private: false },
  { name: 'cancel', admin: false, private: false },
  { name: 'settings', admin: false, private: true, menu: true },
  { name: 'stats', admin: true, private: true, menu: true },
  { name: 'logs', admin: true, private: true },
  { name: 'addgroup', admin: true, private: false },
  { name: 'listgroups', admin: true, private: true },
  { name: 'webui', admin: false, private: true, menu: true },
  { name: 'alias', admin: true, private: true },
  { name: 'rss', admin: false, private: false, groupAdmin: true, menu: true },
  { name: 'rate', admin: false, private: false, menu: true },
  { name: 'weather', admin: false, private: false, menu: true },
  { name: 'forecast', admin: false, private: false },
  { name: 'sticker', admin: false, private: true },
  { name: 'subconv', admin: false, private: true, menu: true },
  { name: 'contact', admin: false, private: true, menu: true },
  { name: 'shuo', admin: true, private: true, menu: true },
  { name: 'remind', admin: false, private: false, menu: true },
  { name: 'emby', admin: false, private: false, privateAdmin: true, menu: true },
  { name: 'sauce', admin: false, private: false, menu: true },
  { name: 'mail', admin: true, private: true, menu: true },
  { name: 'mod', admin: false, private: false, group: true, groupAdmin: true, menu: true },
  { name: 'report', admin: false, private: false, group: true, menu: true },
  { name: 'warn', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'warnings', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'unwarn', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'mute', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'unmute', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'kick', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'ban', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'unban', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'pin', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'unpin', admin: false, private: false, group: true, groupAdmin: true },
  { name: 'ai', admin: false, private: false, menu: true },
  { name: 'chats', admin: false, private: false },
  { name: 'memory', admin: false, private: true },
  { name: 'tasks', admin: false, private: false },
] as const;

const menuPriority: readonly string[] = [
  'ai', 'settings', 'mail', 'emby', 'sauce', 'remind', 'weather', 'rate', 'rss',
  'shuo', 'subconv', 'report', 'mod', 'contact', 'webui', 'stats',
  'help',
];

export function visibleCommands(admin: boolean, privateChat: boolean, groupAdmin = false) {
  return commands.filter(command => (!command.admin || admin) && (!command.private || privateChat)
    && (!('privateAdmin' in command && command.privateAdmin) || !privateChat || admin)
    && (!(('group' in command) && command.group) || !privateChat)
    && (!('groupAdmin' in command && command.groupAdmin) || privateChat || admin || groupAdmin));
}

export function suggestCommands(name: string, admin: boolean, privateChat: boolean, aliasesFor: (command: string) => readonly string[], groupAdmin = false): string[] {
  const input = Array.from(name.normalize('NFKC').toLowerCase());
  if (input.length < 2 || input.length > 32) return [];
  const limit = input.length >= 6 ? 2 : 1;
  const matches: { name: string; distance: number }[] = [];
  for (const command of visibleCommands(admin, privateChat, groupAdmin)) {
    let best = limit + 1;
    for (const candidate of [command.name, ...aliasesFor(command.name)]) {
      const target = Array.from(candidate);
      if (Math.abs(input.length - target.length) > limit) continue;
      const distance = Array.from({ length: input.length + 1 }, (_, row) =>
        Array.from({ length: target.length + 1 }, (_, column) => row === 0 ? column : column === 0 ? row : 0));
      for (let row = 1; row <= input.length; row++) {
        for (let column = 1; column <= target.length; column++) {
          distance[row]![column] = Math.min(distance[row - 1]![column]! + 1, distance[row]![column - 1]! + 1,
            distance[row - 1]![column - 1]! + (input[row - 1] === target[column - 1] ? 0 : 1));

          if (row > 1 && column > 1 && input[row - 1] === target[column - 2] && input[row - 2] === target[column - 1]) {
            distance[row]![column] = Math.min(distance[row]![column]!, distance[row - 2]![column - 2]! + 1);
          }
        }
      }
      best = Math.min(best, distance[input.length]![target.length]!);
      if (best === 0) return [];
    }
    if (best <= limit) matches.push({ name: command.name, distance: best });
  }
  matches.sort((left, right) => left.distance - right.distance);
  return matches.filter(match => match.distance === matches[0]?.distance).slice(0, 3).map(match => match.name);
}

export function menuCommands(language: Locale, admin: boolean, privateChat: boolean, groupAdmin = false): BotCommand[] {
  const t = translator(language);
  const rank = (name: string) => {
    const idx = menuPriority.indexOf(name);
    return idx === -1 ? menuPriority.length : idx;
  };
  return visibleCommands(admin, privateChat, groupAdmin)
    .filter(command => 'menu' in command && command.menu)
    .sort((a, b) => rank(a.name) - rank(b.name))
    .map(command => ({ command: command.name, description: t(`bot:commands.${command.name}`) }));
}

export function menuLanguages(defaultLanguage: Locale): readonly (readonly ['' | 'en' | 'zh' | 'ja', Locale])[] {
  return [['', defaultLanguage], ['en', 'en'], ['zh', defaultLanguage === 'zh-TW' ? 'zh-TW' : 'zh-CN'], ['ja', 'ja']];
}

export function helpMarkdown(language: Locale, admin: boolean, privateChat: boolean, groupAdmin = false): string {
  const t = translator(language);
  const tableKey = admin || (!privateChat && groupAdmin)
    ? 'bot:help.table'
    : privateChat
      ? 'bot:help.guestTable'
      : 'bot:help.groupTable';
  const detailsKey = admin
    ? 'bot:help.details'
    : privateChat
      ? 'bot:help.guestDetails'
      : 'bot:help.groupDetails';
  return [
    t('bot:help.intro'),
    t(tableKey),
    t(detailsKey),
    ...(admin ? [t(privateChat ? 'bot:help.adminPrivate' : 'bot:help.adminGroup')] : []),
    t('bot:help.githubStar'),
  ].join('\n\n');
}
