import type { Message } from './types';

export declare function normalizeMessage(m: Message): Message;
export declare function normalizeMessages(msgs: Message[]): Message[];
export declare function dedupeMessages(msgs: Message[]): Message[];
