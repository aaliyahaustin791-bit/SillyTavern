/**
 * Message helpers: {{messageAt}}, {{messagesBy}} and {{chatAge}}.
 *
 * Messages are read from SillyTavern.getContext().chat — the live chat array,
 * the same source the iteration family walks — so indices are real chat
 * indices (0 is the first message, system messages included) and negative
 * indices count back from the end, exactly like a JS array.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';

/** @returns {any[]} */
function getChat() {
    try {
        const chat = SillyTavern.getContext().chat;
        return Array.isArray(chat) ? chat : [];
    } catch {
        return [];
    }
}

/**
 * Converts whatever ST has stored as a timestamp into epoch milliseconds.
 * send_date is usually a formatted string ("December 17, 2026 10:39am"),
 * chat metadata uses milliseconds (or seconds in older data).
 *
 * @param {any} value
 * @returns {number | null}
 */
function toEpochMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value < 1e12 ? value * 1000 : value;
    }
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Human-readable elapsed time: "just now", "5 minutes", "3 hours", "2 days"…
 *
 * @param {number} ms
 * @returns {string}
 */
function formatAge(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 45) return 'just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'}`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days} day${days === 1 ? '' : 's'}`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months} month${months === 1 ? '' : 's'}`;
    const years = Math.floor(days / 365);
    return `${years} year${years === 1 ? '' : 's'}`;
}

/** Registers the message helper family. */
export function registerMessageMacros() {
    MacroRegistry.registerMacro('messageAt', {
        category: MacroCategory.CHAT,
        unnamedArgs: [{ name: 'index', description: 'Chat index, 0-based (default 0, the first message); negative counts back from the last message.', optional: true }],
        description: 'Content of the message at an index. {{messageAt::0}} is the first message, {{messageAt::-1}} the last, {{messageAt::-2}} the one before it.',
        returns: 'The message text, or an empty string when the index is out of range.',
        exampleUsage: ['{{messageAt::0}}', '{{messageAt::-2}}'],
        aliases: [
            { alias: 'message_at', visible: false },
            { alias: 'msgAt', visible: false },
        ],
        handler: ({ unnamedArgs }) => {
            const chat = getChat();
            if (chat.length === 0) return '';
            const raw = Number.parseInt(String(unnamedArgs[0] ?? '').trim(), 10);
            let index = Number.isFinite(raw) ? raw : 0;
            if (index < 0) index += chat.length;
            return String(chat[index]?.mes ?? '');
        },
    });

    MacroRegistry.registerMacro('messagesBy', {
        category: MacroCategory.CHAT,
        unnamedArgs: [
            { name: 'name', description: 'Speaker name exactly as it appears on the message (e.g. {{user}} or {{char}}).' },
            { name: 'count', description: 'How many recent messages to collect (default 3).', optional: true },
        ],
        description: 'The last N messages from one speaker, most recent first, one per line. {{messagesBy::{{char}}::2}} gives their two newest messages.',
        returns: 'The matching messages joined by newlines, or an empty string when there are none.',
        exampleUsage: ['{{messagesBy::{{char}}::3}}', '{{messagesBy::{{user}}::1}}'],
        aliases: [
            { alias: 'messages_by', visible: false },
            { alias: 'msgBy', visible: false },
        ],
        handler: ({ unnamedArgs }) => {
            const name = String(unnamedArgs[0] ?? '').trim();
            if (name === '') return '';
            const parsed = Number.parseInt(String(unnamedArgs[1] ?? '').trim(), 10);
            const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 3;

            const chat = getChat();
            const matched = [];
            for (let i = chat.length - 1; i >= 0 && matched.length < limit; i--) {
                const message = chat[i];
                if (String(message?.name ?? '') === name) {
                    matched.push(String(message?.mes ?? ''));
                }
            }
            return matched.join('\n');
        },
    });

    MacroRegistry.registerMacro('chatAge', {
        category: MacroCategory.TIME,
        description: 'Human-readable age of this chat, measured from the earliest message timestamp (or chat_metadata.create_date when the chat data carries one). Reads "just now" for a fresh chat and "unknown" when there are no timestamps at all.',
        returns: 'An elapsed-time phrase such as "3 days", or "unknown".',
        exampleUsage: ['{{chatAge}}'],
        aliases: [{ alias: 'chat_age', visible: false }],
        handler: () => {
            let anchor = null;
            try {
                const metadata = SillyTavern.getContext().chatMetadata ?? {};
                anchor = toEpochMs(metadata.create_date) ?? toEpochMs(metadata.created_at);
            } catch {
                anchor = null;
            }

            if (anchor === null) {
                for (const message of getChat()) {
                    const ms = toEpochMs(message?.send_date);
                    if (ms !== null) {
                        anchor = ms;
                        break;
                    }
                }
            }

            if (anchor === null) return 'unknown';
            return formatAge(Date.now() - anchor);
        },
    });
}
