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
 * v0.2: NemoPresetExt's ReSwipe feature (enableReSwipe) also injects a user
 * message on swipes that quotes the ENTIRE previous take as a "previously
 * rejected swipe" and tells the model to "think about why it was likely
 * rejected" — with no reason given. The model concludes nothing was wrong and
 * rewords the same beat. So when that wrapper is detected in the prompt, the
 * directive supplies the missing rejection reason; and the template now tells
 * the model to rewrite the tracker/state fields for its own take instead of
 * copying the rejected one's.
 *
 * Everything here is a pure function or a small state machine so it can be
 * tested under plain Node (see the harness) without loading ST.
 */

/** Current template version — bump when DEFAULT_TEMPLATE changes. */
export const TEMPLATE_VERSION = 2;

/**
 * Placeholders: {take} = take number, {opening} = excerpt of the rejected take,
 * {rejection} = the rejection-reason line (dropped when the prompt has no
 * rejection wrapper). Lines whose placeholder resolves empty are removed.
 */
export const DEFAULT_TEMPLATE = `[ALTERNATIVE TAKE {take} — a replacement for the rejected take]
- The rejected take opened with: "{opening}"
- {rejection}
- Do not reuse that opening image, staging or sentence pattern, and do not replay its beats in the same order.
- Choose a DIFFERENT option from the ones already available in the story state (who acts first, which thread advances, what interrupts, which offer is answered) and commit to it.
- Rewrite the state and tracker fields you output so they describe THIS take's outcome — do not copy the rejected take's resolved / unresolved / toward-next / pending lines.
- Everything else stays: same point in continuity, same output format and tracker labels, same voice and content rules.`;

/** Templates shipped in earlier versions; migrated to DEFAULT_TEMPLATE on boot. */
export const LEGACY_TEMPLATES = [
    '[ALTERNATIVE TAKE {take} — this is a re-roll of the same moment]\n- The previous take opened with: "{opening}"\n- Do not reuse that opening image, staging or sentence pattern, and do not replay the previous take\'s beats in the same order.\n- Choose a DIFFERENT option from the ones already on the table (who acts first, which thread advances, what interrupts, which offer is answered) and commit to it.\n- Keep everything else unchanged: same point in continuity, same trackers and output format, same voice and content rules.',
];

/** The line substituted for {rejection} when a rejection wrapper is present. */
export const REJECTION_REASON = 'Rejection reason: it was rejected for repeating the beat before it — the same opening image, the same staging, the same outcome. That repetition is the thing to fix.';

/** Generation types that are re-rolls of an existing AI message. */
const REROLL_TYPES = new Set(['regenerate', 'swipe']);

/** How long a captured nudge stays armed if the prompt never arrives. */
export const DEFAULT_TTL_MS = 120000;

/**
 * Index of the rejection wrapper message (NemoPresetExt ReSwipe, or any
 * equivalent): a message quoting the rejected take as a negative example, or
 * -1. Scans the whole prompt: ST's prompt manager places its own blocks AFTER
 * the interceptor's injection, so the wrapper sits several messages from the
 * end (measured: 6 messages from the end when the nudge fires).
 *
 * @param {any[]} chat
 * @returns {number}
 */
export function findRejectionWrapper(chat) {
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const content = String(chat[i]?.content ?? chat[i]?.mes ?? '');
        if (/previously rejected swipe/i.test(content)) return i;
        if (chat[i]?.extra?.nemo_reswipe === true) return i;
    }
    return -1;
}

/**
 * @param {any[]} chat
 * @returns {boolean}
 */
export function hasRejectionWrapper(chat) {
    return findRejectionWrapper(chat) >= 0;
}

/**
 * Shrinks the rejected take quoted inside the wrapper to its first `head` and
 * last `tail` chars, leaving the instruction and the code fence intact. This is
 * the heavyweight anchor: NemoPresetExt quotes the previous take verbatim
 * (~23k chars in the tracked chat), and a model handed a full copy of its own
 * last reply paraphrases it no matter what the surrounding text asks for.
 *
 * @param {any[]} chat
 * @param {{ head?: number, tail?: number }} [options]
 * @returns {{ trimmed: boolean, omitted: number }}
 */
export function trimRejectedQuote(chat, { head = 400, tail = 300 } = {}) {
    const index = findRejectionWrapper(chat);
    if (index < 0) return { trimmed: false, omitted: 0 };
    const message = chat[index];
    if (!message || typeof message !== 'object') return { trimmed: false, omitted: 0 };
    const key = Object.prototype.hasOwnProperty.call(message, 'content') ? 'content' : 'mes';
    const text = String(message[key] ?? '');
    const marker = text.toLowerCase().indexOf('previously rejected swipe:');
    if (marker < 0) return { trimmed: false, omitted: 0 };

    const after = text.slice(marker);
    const fence = after.match(/^([^\n]*\n)(\s*(`{3,})\s*\n)([\s\S]*?)(\n\s*\3\s*)$/);
    if (!fence) return { trimmed: false, omitted: 0 };
    const [, labelLine, openFence, , body, closeFence] = fence;
    if (body.length <= head + tail + 80) return { trimmed: false, omitted: 0 };

    const omitted = body.length - head - tail;
    const trimmed = `${body.slice(0, head)}\n…[${omitted} chars of the rejected take omitted]…\n${body.slice(-tail)}`;
    message[key] = text.slice(0, marker) + labelLine + openFence + trimmed + closeFence;
    return { trimmed: true, omitted };
}

/**
 * Fills in missing settings keys and upgrades a stock old template to the
 * current one. User-edited templates are left alone.
 *
 * @param {any} settings
 * @returns {any} the same object, migrated in place
 */
export function migrateSettings(settings) {
    const s = settings && typeof settings === 'object' ? settings : {};
    if (s.enabled === undefined) s.enabled = true;
    if (s.openingChars === undefined) s.openingChars = 220;
    if (s.trimRejected === undefined) s.trimRejected = true;
    if (s.trimHead === undefined) s.trimHead = 400;
    if (s.trimTail === undefined) s.trimTail = 300;
    if (typeof s.template !== 'string' || s.template.trim() === '') s.template = DEFAULT_TEMPLATE;

    const version = Number(s.templateVersion ?? 1);
    if (version < TEMPLATE_VERSION) {
        const current = s.template.trim();
        if (LEGACY_TEMPLATES.some(legacy => legacy.trim() === current)) {
            s.template = DEFAULT_TEMPLATE;
        }
        s.templateVersion = TEMPLATE_VERSION;
    }
    return s;
}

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
 * Builds the directive text. Any line carrying a placeholder that resolves to
 * empty ({opening} with no previous take, {rejection} without a rejection
 * wrapper) is dropped, so the directive never dangles a reference to material
 * the model cannot see.
 *
 * @param {{ takeNumber?: number, opening?: string, reSwipe?: boolean }} nudge
 * @param {string} [template]
 * @returns {string}
 */
export function buildNudge({ takeNumber = 1, opening = '', reSwipe = false } = {}, template = DEFAULT_TEMPLATE) {
    const raw = String(template ?? '').trim();
    if (raw === '') return '';
    const excerpt = String(opening ?? '');
    const rejection = reSwipe ? REJECTION_REASON : '';
    const lines = raw
        .split('\n')
        .filter(line => {
            if (line.includes('{opening}') && excerpt === '') return false;
            if (line.includes('{rejection}') && rejection === '') return false;
            return true;
        });
    return lines.join('\n')
        .replace(/\{take\}/g, String(takeNumber))
        .replace(/\{opening\}/g, excerpt)
        .replace(/\{rejection\}/g, rejection)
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
            const reSwipe = hasRejectionWrapper(chat);
            if (reSwipe && settings.trimRejected !== false) {
                const { trimmed, omitted } = trimRejectedQuote(chat, {
                    head: settings.trimHead ?? 400,
                    tail: settings.trimTail ?? 300,
                });
                if (trimmed) console.log(`[Reroll Nudge] trimmed ${omitted} chars from the quoted rejected take.`);
            }
            const directive = buildNudge({ ...pending, reSwipe }, settings.template ?? DEFAULT_TEMPLATE);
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
