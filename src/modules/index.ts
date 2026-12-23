import type { ModuleMetadata } from '../../shared/schemas/index.js';
import { aliasMetadata, rssMetadata, rateMetadata, weatherMetadata, stickerMetadata, subconvMetadata, relayMetadata, moderationMetadata, shuoMetadata, remindMetadata, embyMetadata, sauceMetadata, mailMetadata } from './metadata.js';

export const modules: readonly { metadata: ModuleMetadata }[] = Object.freeze([{ metadata: aliasMetadata }, { metadata: rssMetadata }, { metadata: rateMetadata }, { metadata: weatherMetadata }, { metadata: stickerMetadata }, { metadata: subconvMetadata }, { metadata: relayMetadata }, { metadata: moderationMetadata }, { metadata: shuoMetadata }, { metadata: remindMetadata }, { metadata: embyMetadata }, { metadata: sauceMetadata }, { metadata: mailMetadata }]);
