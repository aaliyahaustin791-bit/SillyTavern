/**
 * Reroll Nudge — pure logic (no SillyTavern imports).
 *
 * Why this exists: on a long, heavily-tracked chat the preset's state blocks
 * already name the next beat, so re-rolling regenerates the same scene almost
 * verbatim (measured: 88-92% of sentences identical between consecutive takes
 * on a 105k-token prompt). The model samples fine — the prompt is what's
 * pinned. This adds one hidden system message to the END of the prompt, on
 * regenerate/swipe only, quoting the previous take's opening and requiring a
 * different option from the ones already on the table.
 *
 * Everything here is a pure function or a small state machine so it can be
 * tested under plain Node (see the harness) without loading ST.
 */

/** Placeholders: {take} = take number, {opening} = excerpt of the previous take. */
export const DEFAULT_TEMPLATE = `[ALTERNATIVE TAKE {take} — this is a re-roll of the same moment]
- The previous take opened with: "{opening}"
- Do not reuse that opening image, staging or sentence pattern, and do not replay the previous take's beats in the same order.
- Choose a DIFFERENT option from the ones already on the table (who acts first, which thread advances, what interrupts, which offer is answered) and commit to it.
- Keep everything else unchanged: same point in continuity, same trackers and output format, same voice and content rules.`;

/** Generation types that are re-rolls of an existing AI message. */
const REROLL_TYPES = new Set(['regenerate', 'swipe']);

/** How long a captured nudge stays armed if the prompt never arrives. */
export const DEFAULT_TTL_MS = 120000;

/**
 * @param {string} type GENERATION_STARTED type ('normal', 'regenerate', 'swipe', 'continue', 'impersonate', 'quiet'…)
 * @returns {boolean}
 */
export function shouldNudge(type) {
    return REROLL_TYPES.has(String(type ?? ''));
}

/**
 * Removes leading fenced blocks (the JSON tracker presets emit at the top of a
 * reply) so the excerpt is prose rather than a state dump.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripLeadingFences(text) {
    let s = String(text ?? '');
    // Only leading fences — a fence later in the text may be part of the story.
    s = s.replace(/^\s*```[^\n]*\n[\s\S]*?```\s*/i, '');
    s = s.replace(/^\s*```[^\n]*\n[\s\S]*?```\s*/i, '');
    return s;
}

/**
 * First ~maxChars of the previous take's prose, tag-free and single-spaced.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function extractOpening(text, maxChars = 220) {
    let s = stripLeadingFences(text);
    s = s.replace(/<[^>]*>/g, ' ');
    s = s.replace(/\*\*/g, '');
    s = s.replace(/^[\s*_`>#-]+/, '');
    s = s.replace(/\s+/g, ' ').trim();
    if (s === '') return '';
    const limit = Math.max(40, Number.isFinite(Number(maxChars)) ? Number(maxChars) : 220);
    if (s.length <= limit) return s;
    const cut = s.slice(0, limit);
    const lastSpace = cut.lastIndexOf(' ');
    const trimmed = (lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,;:.\s]+$/, '');
    return `${trimmed}…`;
}

/**
 * Builds the directive text. Lines containing {opening} are dropped when there
 * is no previous take (first generation, empty message).
 *
 * @param {{ takeNumber?: number, opening?: string }} nudge
 * @param {string} [template]
 * @returns {string}
 */
export function buildNudge({ takeNumber = 1, opening = '' } = {}, template = DEFAULT_TEMPLATE) {
    const raw = String(template ?? '').trim();
    if (raw === '') return '';
    const excerpt = String(opening ?? '');
    const lines = raw
        .split('\n')
        .filter(line => excerpt !== '' || !line.includes('{opening}'));
    return lines.join('\n')
        .replace(/\{take\}/g, String(takeNumber))
        .replace(/\{opening\}/g, excerpt)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Finds the AI message a re-roll is targeting: the last non-user, non-system
 * message in the chat.
 *
 * @param {any[]} chat
 * @returns {number} index, or -1
 */
export function findTargetMessageIndex(chat) {
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m) continue;
        if (m.is_user === true || m.is_system === true) continue;
        return i;
    }
    return -1;
}

/**
 * The take currently selected on a message: its swipe text (or its plain text
 * when the message has no swipes yet).
 *
 * @param {any} message
 * @returns {string}
 */
export function currentTakeText(message) {
    if (!message) return '';
    const swipes = Array.isArray(message.swipes) ? message.swipes : [];
    if (swipes.length > 0) {
        const id = Number.isInteger(message.swipe_id) ? message.swipe_id : swipes.length - 1;
        const text = swipes[id] ?? swipes[swipes.length - 1];
        if (typeof text === 'string') return text;
    }
    return String(message.mes ?? '');
}

/**
 * State machine:
 *   GENERATION_STARTED(regenerate|swipe) → capture the previous take
 *   CHAT_COMPLETION_PROMPT_READY          → append the directive (system, last)
 *   GENERATION_STARTED(anything else)     → disarm
 *
 * The capture is deliberately kept armed across prompt-ready calls (a retry
 * should still be nudged) and expires after ttlMs so a cancelled generation
 * can never nudge the next normal one.
 *
 * @param {{
 *   getChat: () => any[],
 *   getSettings: () => { enabled?: boolean, openingChars?: number, template?: string },
 *   now?: () => number,
 *   ttlMs?: number,
 * }} deps
 */
export function createRerollNudge({ getChat, getSettings, now = Date.now, ttlMs = DEFAULT_TTL_MS }) {
    /** @type {{ opening: string, takeNumber: number, at: number } | null} */
    let pending = null;

    function disarm() {
        pending = null;
    }

    return {
        disarm,
        peek() {
            return pending;
        },

        /**
         * @param {string} type
         * @param {boolean} [dryRun]
         */
        generationStarted(type, dryRun = false) {
            if (dryRun) return disarm();
            const settings = getSettings() || {};
            if (!settings.enabled || !shouldNudge(type)) return disarm();

            const chat = getChat();
            const index = findTargetMessageIndex(chat);
            const message = index >= 0 ? chat[index] : null;
            const swipes = Array.isArray(message?.swipes) ? message.swipes : [];
            const opening = extractOpening(currentTakeText(message), settings.openingChars ?? 220);
            const takeNumber = (swipes.length > 0 ? swipes.length : (message ? 1 : 0)) + 1;

            pending = { opening, takeNumber, at: now() };
        },

        /**
         * Appends the directive IN PLACE — ST's chat-completion prompt is the
         * array it hands us, and in-place mutation is the only edit both prompt
         * paths pick up.
         *
         * @param {any[]} chat
         * @returns {boolean} true when a message was appended
         */
        promptReady(chat) {
            if (!pending) return false;
            if (now() - pending.at > ttlMs) {
                disarm();
                return false;
            }
            if (!Array.isArray(chat)) return false;

            const settings = getSettings() || {};
            const directive = buildNudge(pending, settings.template ?? DEFAULT_TEMPLATE);
            if (directive === '') return false;

            chat.push({ role: 'system', content: directive, __rerollNudge: true });
            return true;
        },
    };
}

/**
 * Convenience for tests/tools: does this prompt array already carry a nudge?
 *
 * @param {any[]} chat
 * @returns {boolean}
 */
export function hasNudgeMessage(chat) {
    return Array.isArray(chat) && chat.some(m => m && m.__rerollNudge === true);
}
