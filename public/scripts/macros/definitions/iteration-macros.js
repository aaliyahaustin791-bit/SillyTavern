/**
 * Iteration macros: {{foreach}}, {{map}}, {{filter}}, {{some}}, {{every}} and
 * the scope walkers {{foreachMessage}} / {{foreachVar}} / {{foreachGlobalVar}}.
 *
 * Design notes (ST-Fork specific):
 *  - All of these take a scoped body, so they are registered with
 *    `delayArgResolution` (the body is never pre-resolved), `list: true` (the
 *    optional arguments are variadic and the body is appended last) and
 *    `acceptsScoped` so the walker still pairs the block.
 *  - Loop bindings are written into the LOCAL variable store (same place
 *    {{setvar}} writes), which is what makes {{.item}}, {{getvar::item}} and
 *    the `.item_index` family work inside the body without a new resolution
 *    path. The previous values of every binding are snapshotted first and
 *    restored in a finally block, so loops are hygienic: a loop can reuse a
 *    name the caller already owns, and {{.item}} never survives the loop.
 *  - Nothing is executed for an empty list, and {{filter}}/{{some}}/{{every}}
 *    evaluate the body with the same condition rules as {{if}}
 *    (MacroConditions), so comparisons, negation and the falsy set match.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { isConditionTruthy, resolveInlineShorthands } from '../engine/MacroConditions.js';
import { chat_metadata } from '../../../script.js';
import { extension_settings } from '../../extensions.js';

/** Hard ceiling on items/variables/messages a single loop may walk. */
const MAX_ITERATION_ITEMS = 1000;

/** Suffixes bound alongside the loop variable itself. */
const LOOP_SUFFIXES = ['', '_index', '_number', '_count', '_first', '_last'];

/** @returns {{ local: any, global: any }} */
function getVariableStores() {
    try {
        const context = SillyTavern.getContext();
        return { local: context.variables.local, global: context.variables.global };
    } catch {
        return { local: undefined, global: undefined };
    }
}

/**
 * Splits a delimited string into trimmed, non-empty items.
 * An empty delimiter means "one item, the whole string" (never char-split).
 *
 * @param {string} value
 * @param {string} delimiter
 * @returns {string[]}
 */
function parseDelimitedList(value, delimiter) {
    if (typeof value !== 'string' || value.trim() === '') return [];
    const parts = delimiter === '' ? [value] : value.split(delimiter);
    return parts.map(part => part.trim()).filter(part => part !== '');
}

/** @param {string[]} items */
function formatList(items) {
    return items.join(', ');
}

/** @param {string} varName @param {string[]} extra */
function loopKeys(varName, extra = []) {
    return [...LOOP_SUFFIXES, ...extra].map(suffix => `${varName}${suffix}`);
}

/**
 * @param {any} store
 * @param {string[]} keys
 * @returns {Map<string, { existed: boolean, value: any }>}
 */
function snapshotVars(store, keys) {
    const saved = new Map();
    for (const key of keys) {
        const existed = store.has(key) === true;
        saved.set(key, { existed, value: existed ? store.get(key) : undefined });
    }
    return saved;
}

/**
 * @param {any} store
 * @param {Map<string, { existed: boolean, value: any }>} saved
 */
function restoreVars(store, saved) {
    for (const [key, previous] of saved) {
        if (previous.existed) {
            store.set(key, previous.value);
        } else {
            store.del(key);
        }
    }
}

/**
 * @param {any} store
 * @param {string} varName
 * @param {string} item
 * @param {number} index
 * @param {number} count
 */
function bindLoopVars(store, varName, item, index, count) {
    store.set(varName, item);
    store.set(`${varName}_index`, String(index));
    store.set(`${varName}_number`, String(index + 1));
    store.set(`${varName}_count`, String(count));
    store.set(`${varName}_first`, index === 0 ? 'true' : '');
    store.set(`${varName}_last`, index === count - 1 ? 'true' : '');
}

/**
 * Splits the appended arguments into the leading named argument, the optional
 * extras, and the raw body. When a block macro is called without its named
 * argument (`{{foreachMessage}}...{{/foreachMessage}}`) the single appended
 * argument IS the body, so it may not be mistaken for an argument.
 *
 * @param {any} ctx
 * @returns {{ first: string, extras: string[], body: string }}
 */
function splitArgs(ctx) {
    const unnamed = String(ctx.unnamedArgs?.[0] ?? '');
    const extras = Array.isArray(ctx.list) ? [...ctx.list] : [];
    if (extras.length === 0) {
        return { first: '', extras: [], body: unnamed };
    }
    const body = extras.pop() ?? '';
    return { first: unnamed, extras, body };
}

/**
 * Reads the shared `{{macro::list::var::delimiter}}body{{/macro}}` signature.
 * The body is the last appended argument (only when the block form is used).
 *
 * @param {any} ctx MacroExecutionContext
 * @returns {{ items: string[], varName: string, extras: string[], body: string, store: any } | null}
 */
function readLoopArgs(ctx) {
    const { name, isScoped, resolve, warn } = ctx;

    if (!isScoped) {
        warn(`{{${name}}} needs a block body: {{${name}::a,b,c}}...{{/${name}}}`);
        return null;
    }

    const { first, extras, body: rawBody } = splitArgs(ctx);
    // Delimiters keep their exact text (a caller may want " - "); only names
    // are trimmed.
    const resolvedExtras = extras.map(extra => String(resolve(String(extra)) ?? ''));

    const listRaw = String(resolve(first) ?? '');
    const delimiter = resolvedExtras[1] === undefined ? ',' : resolvedExtras[1];
    let items = parseDelimitedList(listRaw, delimiter);
    const varName = (resolvedExtras[0] ?? '').trim() || 'item';

    if (items.length > MAX_ITERATION_ITEMS) {
        warn(`{{${name}}} capped at ${MAX_ITERATION_ITEMS} items (got ${items.length})`);
        items = items.slice(0, MAX_ITERATION_ITEMS);
    }

    return { items, varName, extras: resolvedExtras, body: rawBody, store: getVariableStores().local };
}

/**
 * Resolves a scoped body once, applying the same whitespace shaping as
 * {{if}} (dedent/trim unless the `#` flag asked to preserve it).
 *
 * @param {any} ctx
 * @param {string} body
 * @returns {string}
 */
function resolveBody(ctx, body) {
    const resolved = String(ctx.resolve(body) ?? '');
    return ctx.flags?.preserveWhitespace ? resolved : ctx.trimContent(resolved);
}

/**
 * Resolves the body and evaluates it as an {{if}}-style condition.
 *
 * @param {any} ctx
 * @param {string} body
 * @returns {boolean}
 */
function bodyIsTruthy(ctx, body) {
    let text = resolveBody(ctx, body).trim();
    // Safety re-resolve for values produced by macros that expand to macros.
    if (text.includes('{{')) {
        const again = String(ctx.resolve(text) ?? '').trim();
        if (again !== text) text = again;
    }
    // A literal leading ! in the body text inverts the condition, exactly like
    // {{if !cond}}.
    let inverted = false;
    if (/^!\s*/.test(text)) {
        inverted = true;
        text = text.replace(/^!\s*/, '');
    }
    const truthy = isConditionTruthy(resolveInlineShorthands(text, getVariableStores()));
    return inverted ? !truthy : truthy;
}

/** Shared registration shim for the five list macros. */
function registerListMacros() {
    /**
     * @param {string} name
     * @param {object} options
     */
    const register = (name, options) => MacroRegistry.registerMacro(name, {
        category: MacroCategory.UTILITY,
        delayArgResolution: true,
        list: true,
        acceptsScoped: true,
        unnamedArgs: [
            {
                name: 'list',
                optional: true,
                description: 'Delimited list to iterate (default delimiter is a comma).',
            },
        ],
        ...options,
    });

    register('foreach', {
        description: 'Resolve the body once per list item and concatenate the results. Usage: {{foreach::a,b,c::x}}[{{.x}}]{{/foreach}}. Optional args: loop variable name (default "item"), input delimiter (default ","). Bindings: .item, .item_index (0-based), .item_number (1-based), .item_count, .item_first, .item_last.',
        returns: 'Concatenated body output for every item.',
        exampleUsage: [
            '{{foreach::a,b,c}}<{{.item}}>{{/foreach}}',
            '{{foreach::a|b|c::x::|}}[{{.x_number}}/{{.x_count}}]{{/foreach}}',
        ],
        aliases: [
            { alias: 'each', visible: false },
            { alias: 'for_each', visible: false },
        ],
        handler: ctx => {
            const parsed = readLoopArgs(ctx);
            if (!parsed || !parsed.store) return '';
            if (parsed.items.length === 0) return '';

            const { items, varName, body, store } = parsed;
            const saved = snapshotVars(store, loopKeys(varName));
            let output = '';
            try {
                for (let i = 0; i < items.length; i++) {
                    bindLoopVars(store, varName, items[i], i, items.length);
                    output += resolveBody(ctx, body);
                }
            } finally {
                restoreVars(store, saved);
            }
            return output;
        },
    });

    register('map', {
        description: 'Transform each list item with the body and join the results. Usage: {{map::a,b,c::x}}[{{.x}}]{{/map}}. Optional args: loop variable name, input delimiter, output delimiter (default ", "). Empty results are dropped.',
        returns: 'Joined list of transformed items.',
        exampleUsage: [
            '{{map::a,b,c::x}}<{{.x}}>{{/map}}',
            '{{map::1;2;3::n::;:: | }}{{.n_number}}{{/map}}',
        ],
        aliases: [{ alias: 'collect', visible: false }],
        handler: ctx => {
            const parsed = readLoopArgs(ctx);
            if (!parsed || !parsed.store) return '';
            if (parsed.items.length === 0) return '';

            const { items, varName, body, store, extras } = parsed;
            const outputDelimiter = extras[2] === undefined ? ', ' : extras[2];
            const saved = snapshotVars(store, loopKeys(varName));
            /** @type {string[]} */
            const mapped = [];
            try {
                for (let i = 0; i < items.length; i++) {
                    bindLoopVars(store, varName, items[i], i, items.length);
                    mapped.push(resolveBody(ctx, body).trim());
                }
            } finally {
                restoreVars(store, saved);
            }
            return mapped.filter(item => item !== '').join(outputDelimiter);
        },
    });

    register('filter', {
        description: 'Keep the list items whose body is a truthy {{if}}-style condition; returns a comma-separated list. Usage: {{filter::1,5,3::x}}{{.x > 2}}{{/filter}}. Optional args: loop variable name, input delimiter.',
        returns: 'Comma-separated list of items that passed the condition.',
        exampleUsage: [
            '{{filter::1,5,3::x}}{{.x > 2}}{{/filter}}',
            '{{filter::Alice,Bob::p}}{{if .p == Bob}}1{{/if}}{{/filter}}',
        ],
        aliases: [{ alias: 'where', visible: false }],
        handler: ctx => {
            const parsed = readLoopArgs(ctx);
            if (!parsed || !parsed.store) return '';
            if (parsed.items.length === 0) return '';

            const { items, varName, body, store } = parsed;
            const saved = snapshotVars(store, loopKeys(varName));
            /** @type {string[]} */
            const kept = [];
            try {
                for (let i = 0; i < items.length; i++) {
                    bindLoopVars(store, varName, items[i], i, items.length);
                    if (bodyIsTruthy(ctx, body)) kept.push(items[i]);
                }
            } finally {
                restoreVars(store, saved);
            }
            return formatList(kept);
        },
    });

    register('some', {
        description: 'Returns "true" if ANY list item satisfies the body condition, else "". Short-circuits. Usage: {{if {{some::1,5,3::x}}{{.x > 4}}{{/some}}}}...{{/if}}.',
        returns: '"true" or an empty string.',
        exampleUsage: ['{{some::1,5,3::x}}{{.x > 4}}{{/some}}'],
        aliases: [{ alias: 'any', visible: false }],
        handler: ctx => {
            const parsed = readLoopArgs(ctx);
            if (!parsed || !parsed.store) return '';

            const { items, varName, body, store } = parsed;
            const saved = snapshotVars(store, loopKeys(varName));
            let result = false;
            try {
                for (let i = 0; i < items.length; i++) {
                    bindLoopVars(store, varName, items[i], i, items.length);
                    if (bodyIsTruthy(ctx, body)) {
                        result = true;
                        break;
                    }
                }
            } finally {
                restoreVars(store, saved);
            }
            return result ? 'true' : '';
        },
    });

    register('every', {
        description: 'Returns "true" if EVERY list item satisfies the body condition, else "". Vacuously "true" for an empty list. Short-circuits.',
        returns: '"true" or an empty string.',
        exampleUsage: ['{{every::2,4,6::n}}{{.n > 1}}{{/every}}'],
        aliases: [{ alias: 'all', visible: false }],
        handler: ctx => {
            const parsed = readLoopArgs(ctx);
            if (!parsed || !parsed.store) return '';

            const { items, varName, body, store } = parsed;
            const saved = snapshotVars(store, loopKeys(varName));
            let result = true;
            try {
                for (let i = 0; i < items.length; i++) {
                    bindLoopVars(store, varName, items[i], i, items.length);
                    if (!bodyIsTruthy(ctx, body)) {
                        result = false;
                        break;
                    }
                }
            } finally {
                restoreVars(store, saved);
            }
            return result ? 'true' : '';
        },
    });
}

/**
 * Chat history off the ST context, as plain {content, name, is_user} records.
 * @returns {{ content: string, name: string, is_user: boolean }[]}
 */
function getChatMessages() {
    try {
        const chat = SillyTavern.getContext().chat;
        if (!Array.isArray(chat)) return [];
        return chat.map(message => ({
            content: String(message?.mes ?? ''),
            name: String(message?.name ?? ''),
            is_user: message?.is_user === true,
        }));
    } catch {
        return [];
    }
}

function registerMessageLoop() {
    MacroRegistry.registerMacro('foreachMessage', {
        category: MacroCategory.UTILITY,
        delayArgResolution: true,
        list: true,
        acceptsScoped: true,
        unnamedArgs: [
            {
                name: 'count',
                optional: true,
                description: 'Number of most recent messages to walk (default: all). A non-numeric value is read as the loop variable name.',
            },
        ],
        description: 'Walk the chat history, resolving the body once per message. Usage: {{foreachMessage::5::m}}[{{.m_name}}] {{.m}}{{/foreachMessage}}. Bindings: .m (message text), .m_name (author), .m_is_user ("true"/""), plus index/number/count/first/last.',
        returns: 'Concatenated body output for every message walked.',
        exampleUsage: [
            '{{foreachMessage}}{{.msg_name}}: {{.msg}}{{newline}}{{/foreachMessage}}',
            '{{foreachMessage::3::m}}{{.m_number}}/{{.m_count}} {{.m_name}}{{newline}}{{/foreachMessage}}',
        ],
        aliases: [{ alias: 'for_each_message', visible: false }],
        handler: ctx => {
            const { name, isScoped, resolve, warn } = ctx;
            if (!isScoped) {
                warn(`{{${name}}} needs a block body: {{${name}}}...{{/${name}}}`);
                return '';
            }

            const split = splitArgs(ctx);
            const body = split.body;
            const first = String(resolve(split.first) ?? '').trim();
            const second = split.extras[0] === undefined ? '' : String(resolve(String(split.extras[0])) ?? '').trim();

            let count = 0; // 0 = every message
            let varName = 'msg';
            if (first !== '') {
                if (/^\d+$/.test(first)) {
                    count = parseInt(first, 10);
                    if (second) varName = second;
                } else {
                    varName = first;
                }
            }

            let messages = getChatMessages();
            if (count > 0) messages = messages.slice(-count);
            if (messages.length > MAX_ITERATION_ITEMS) {
                warn(`{{${name}}} capped at ${MAX_ITERATION_ITEMS} messages`);
                messages = messages.slice(-MAX_ITERATION_ITEMS);
            }
            if (messages.length === 0) return '';

            const store = getVariableStores().local;
            if (!store) return '';

            const saved = snapshotVars(store, loopKeys(varName, ['_name', '_is_user']));
            let output = '';
            try {
                for (let i = 0; i < messages.length; i++) {
                    const message = messages[i];
                    bindLoopVars(store, varName, message.content, i, messages.length);
                    store.set(`${varName}_name`, message.name);
                    store.set(`${varName}_is_user`, message.is_user ? 'true' : '');
                    output += resolveBody(ctx, body);
                }
            } finally {
                restoreVars(store, saved);
            }
            return output;
        },
    });
}

function registerVariableLoops() {
    /**
     * @param {string} name
     * @param {'local' | 'global'} scope
     * @param {{ alias: string, visible?: boolean }[]} aliases
     */
    const register = (name, scope, aliases) => MacroRegistry.registerMacro(name, {
        category: MacroCategory.UTILITY,
        delayArgResolution: true,
        list: true,
        acceptsScoped: true,
        unnamedArgs: [
            {
                name: 'prefix',
                optional: true,
                description: 'Only variables whose name starts with this prefix are walked (alphabetical order).',
            },
        ],
        description: `Walk ${scope} variables whose name starts with a prefix (alphabetical). Bindings: .item (name after the prefix), .item_key (full name), .item_value, plus index/number/count/first/last. Usage: {{${name}::hp_::p}}{{.p}}={{.p_value}}{{newline}}{{/${name}}}`,
        returns: 'Concatenated body output for every matching variable.',
        exampleUsage: [`{{${name}::hp_::p}}{{.p}}: {{.p_value}}{{newline}}{{/${name}}}`],
        aliases,
        handler: ctx => runVariableLoop(ctx, scope),
    });

    register('foreachVar', 'local', [
        { alias: 'for_each_var', visible: false },
        { alias: 'foreachChatVar', visible: false },
        { alias: 'for_each_chat_var', visible: false },
    ]);
    register('foreachGlobalVar', 'global', [
        { alias: 'foreachGvar', visible: false },
        { alias: 'for_each_global_var', visible: false },
    ]);
}

/**
 * @param {any} ctx
 * @param {'local' | 'global'} scope
 * @returns {string}
 */
function runVariableLoop(ctx, scope) {
    const { name, isScoped, resolve, warn } = ctx;
    if (!isScoped) {
        warn(`{{${name}}} needs a block body: {{${name}::prefix}}...{{/${name}}}`);
        return '';
    }

    const split = splitArgs(ctx);
    const body = split.body;
    const prefix = String(resolve(split.first) ?? '').trim();
    const varName = split.extras[0] === undefined ? '' : (String(resolve(String(split.extras[0])) ?? '').trim() || 'item');

    // Keys come off the backing objects: the variable store API exposes
    // get/set/del/has only, no enumeration.
    /** @type {Record<string, string>} */
    let backing = {};
    try {
        const source = scope === 'global' ? extension_settings?.variables?.global : chat_metadata?.variables;
        if (source && typeof source === 'object') backing = source;
    } catch {
        backing = {};
    }

    // Snapshot the key set BEFORE binding loop vars, so the bindings we write
    // into the local store can never show up in a local-scope walk.
    let matched = Object.keys(backing).filter(key => key.startsWith(prefix)).sort();
    if (matched.length === 0) return '';
    if (matched.length > MAX_ITERATION_ITEMS) {
        warn(`{{${name}}} capped at ${MAX_ITERATION_ITEMS} variables (got ${matched.length})`);
        matched = matched.slice(0, MAX_ITERATION_ITEMS);
    }
    const entries = matched.map(key => /** @type {[string, string]} */ ([key, String(backing[key] ?? '')]));

    const store = getVariableStores().local;
    if (!store) return '';

    const saved = snapshotVars(store, loopKeys(varName, ['_key', '_value']));
    let output = '';
    try {
        for (let i = 0; i < entries.length; i++) {
            const [fullKey, value] = entries[i];
            const id = prefix && fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey;
            bindLoopVars(store, varName, id, i, entries.length);
            store.set(`${varName}_key`, fullKey);
            store.set(`${varName}_value`, value);
            output += resolveBody(ctx, body);
        }
    } finally {
        restoreVars(store, saved);
    }
    return output;
}

/**
 * Registers the iteration macros.
 */
export function registerIterationMacros() {
    registerListMacros();
    registerMessageLoop();
    registerVariableLoops();
}
