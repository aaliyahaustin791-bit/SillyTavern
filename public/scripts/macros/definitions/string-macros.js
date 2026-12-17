/**
 * String helpers: len/upper/lower/capitalize/titlecase, replace/substr/split/
 * join/repeat/wrap, regex replacement, and the approximate-token utilities.
 *
 * Two shapes are supported wherever a text is involved:
 *   inline  {{upper::text}}
 *   scoped  {{upper}}text{{/upper}}
 * For macros with leading options the scoped body always lands in the text
 * slot, so `{{repeat::3}}ab{{/repeat}}` and `{{repeat::3::ab}}` are the same
 * call. Scoped bodies are auto-trimmed by the engine unless the `#` flag is
 * used.
 *
 * Whitespace note: ST's macro parser trims every argument before the handler
 * runs, so a separator or replacement that is only spaces arrives empty. Use
 * the named separators in {@link decodeSeparator} (`space`, `tab`, `nl`,
 * `none`) or write the pattern as a regex (`{{regex::\s+::_}}`) instead.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { decodeSeparator } from '../engine/MacroValueUtils.js';

/**
 * Reads the macro's text: either the declared argument slot or, in the scoped
 * form, the body that the engine appends to the argument list.
 *
 * @param {any} ctx
 * @param {number} slot Index of the text argument when the macro is called inline.
 * @returns {string}
 */
function textOf(ctx, slot) {
    const args = ctx.unnamedArgs ?? [];
    if (ctx.isScoped) {
        // The scoped body is always appended after the inline arguments.
        return String(args[slot + 1] ?? args[slot] ?? '');
    }
    return String(args[slot] ?? '');
}

/** @param {any} ctx @param {number} index @returns {string} */
function argOf(ctx, index) {
    return String(ctx.unnamedArgs?.[index] ?? '');
}

/** Registration shim for single-text transforms (inline or scoped). */
function registerTextTransform(name, description, transform, aliases = []) {
    MacroRegistry.registerMacro(name, {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'text', description: 'Text to process (or pass it as scoped content).', optional: true }],
        acceptsScoped: true,
        description,
        returns: 'The transformed text.',
        exampleUsage: [`{{${name}::some text}}`, `{{${name}}}some text{{/${name}}}`],
        aliases,
        handler: ctx => String(transform(textOf(ctx, 0))),
    });
}

/** Registers the string helper family. */
export function registerStringMacros() {
    // ---- case + length ------------------------------------------------------
    registerTextTransform('len', 'Character count of the text.', text => text.length, [
        { alias: 'length', visible: false },
    ]);
    registerTextTransform('upper', 'Convert text to uppercase.', text => text.toUpperCase(), [
        { alias: 'uppercase', visible: false },
        { alias: 'toUpper', visible: false },
    ]);
    registerTextTransform('lower', 'Convert text to lowercase.', text => text.toLowerCase(), [
        { alias: 'lowercase', visible: false },
        { alias: 'toLower', visible: false },
    ]);
    registerTextTransform('capitalize', 'Uppercase the first character of the text, leaving the rest untouched.', text => (text ? text.charAt(0).toUpperCase() + text.slice(1) : ''));
    registerTextTransform('titlecase', 'Uppercase the first character of every word.', text => text.replace(/\b\p{L}/gu, ch => ch.toUpperCase()));

    registerTextTransform('tokenCount', 'Approximate token count of the text (~4 characters per token — a rough estimate, not the model\'s tokenizer).', text => Math.ceil(text.length / 4), [
        { alias: 'token_count', visible: false },
        { alias: 'tokens', visible: false },
    ]);

    // ---- editing ------------------------------------------------------------
    MacroRegistry.registerMacro('replace', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'find', description: 'Literal text to find (all occurrences, case-sensitive).' },
            { name: 'with', description: 'Replacement text.' },
            { name: 'text', description: 'Source text (or pass it as scoped content).', optional: true },
        ],
        acceptsScoped: true,
        description: 'Replace every occurrence of a literal substring. {{replace::cat::dog}}a cat{{/replace}} → a dog.',
        returns: 'The text with replacements applied.',
        exampleUsage: ['{{replace::cat::dog::the cat sat}}', '{{replace::cat::dog}}the cat sat{{/replace}}'],
        handler: ctx => {
            const find = argOf(ctx, 0);
            const replacement = argOf(ctx, 1);
            const text = textOf(ctx, 2);
            if (find === '') return text;
            return text.split(find).join(replacement);
        },
    });

    MacroRegistry.registerMacro('substr', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'text', description: 'Source text.' },
            { name: 'start', description: 'Start index (0-based; negative counts from the end).' },
            { name: 'end', description: 'End index, exclusive (default: through the end).', optional: true },
        ],
        description: 'Extract a substring by start and optional end index. Negative indices count from the end.',
        returns: 'The extracted substring.',
        exampleUsage: ['{{substr::abcdef::1::4}}', '{{substr::abcdef::-3}}'],
        aliases: [{ alias: 'substring', visible: false }],
        handler: ({ unnamedArgs }) => {
            const text = String(unnamedArgs[0] ?? '');
            const start = Number.parseInt(String(unnamedArgs[1] ?? '0'), 10) || 0;
            const endRaw = unnamedArgs[2];
            if (endRaw === undefined || String(endRaw).trim() === '') return text.slice(start);
            const end = Number.parseInt(String(endRaw), 10);
            return Number.isFinite(end) ? text.slice(start, end) : text.slice(start);
        },
    });

    MacroRegistry.registerMacro('repeat', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'count', description: 'How many times to repeat (0-1000).' },
            { name: 'text', description: 'Text to repeat (or pass it as scoped content).', optional: true },
        ],
        acceptsScoped: true,
        description: 'Repeat a text N times (capped at 1000). Usage: {{repeat::3}}ha{{/repeat}} → hahaha.',
        returns: 'The repeated text.',
        exampleUsage: ['{{repeat::3::ha}}', '{{repeat::3}}ha{{/repeat}}'],
        handler: ctx => {
            const count = Math.max(0, Math.min(1000, Number.parseInt(argOf(ctx, 0), 10) || 0));
            return textOf(ctx, 1).repeat(count);
        },
    });

    MacroRegistry.registerMacro('wrap', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'prefix', description: 'Text placed before the value.' },
            { name: 'suffix', description: 'Text placed after the value.' },
            { name: 'text', description: 'Text to wrap (or pass it as scoped content).', optional: true },
        ],
        acceptsScoped: true,
        description: 'Wrap a text with a prefix and suffix. Returns "" when the text is empty, so optional fields can be wrapped blindly.',
        returns: 'prefix + text + suffix, or "" when the text is empty.',
        exampleUsage: ['{{wrap::"::"}}the line{{/wrap}}', '{{wrap::(::)::note}}'],
        handler: ctx => {
            const text = textOf(ctx, 2);
            if (text === '') return '';
            return argOf(ctx, 0) + text + argOf(ctx, 1);
        },
    });

    MacroRegistry.registerMacro('truncate', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'maxTokens', description: 'Maximum token budget (~4 chars per token).' },
            { name: 'text', description: 'Text to truncate (or pass it as scoped content).', optional: true },
        ],
        acceptsScoped: true,
        description: 'Truncate text to roughly N tokens (~4 chars each), cutting on a word boundary and appending "..." only when something was removed.',
        returns: 'The original text when it fits, else the truncated text ending in "...".',
        exampleUsage: ['{{truncate::50}}{{description}}{{/truncate}}'],
        handler: ctx => {
            const text = textOf(ctx, 1);
            const tokens = Math.max(1, Math.min(10000, Number.parseInt(argOf(ctx, 0), 10) || 100));
            const maxChars = tokens * 4;
            if (text.length <= maxChars) return text;
            const cut = text.slice(0, maxChars);
            const lastSpace = cut.lastIndexOf(' ');
            return (lastSpace > maxChars * 0.8 ? cut.slice(0, lastSpace) : cut) + '...';
        },
    });

    // ---- splitting / joining -------------------------------------------------
    MacroRegistry.registerMacro('split', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'text', description: 'Text to split.' },
            { name: 'delimiter', description: 'Delimiter (default ","). Named separators: space, tab, nl, none.' },
            { name: 'index', description: 'Item index, 0-based; negative counts from the end (default 0).', optional: true },
        ],
        description: 'Split text on a delimiter and return one item. {{split::a, b, c::,::1}} → b.',
        returns: 'The selected item, trimmed; "" when the index is out of range.',
        exampleUsage: ['{{split::red,green,blue::,::2}}', '{{split::one two three::space::-1}}'],
        handler: ({ unnamedArgs }) => {
            const text = String(unnamedArgs[0] ?? '');
            const delimiter = decodeSeparator(String(unnamedArgs[1] ?? '')) || ',';
            const rawIndex = String(unnamedArgs[2] ?? '0');
            const index = Number.parseInt(rawIndex, 10) || 0;
            const parts = text.split(delimiter);
            const item = parts[index < 0 ? parts.length + index : index];
            return item === undefined ? '' : item.trim();
        },
    });

    MacroRegistry.registerMacro('join', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'separator', description: 'Separator placed between items (default ", "). Named separators: space, tab, nl, none.' }],
        list: true,
        description: 'Join the remaining arguments with a separator. {{join:: / ::a::b::c}} → a / b / c. Use the named separators (space, tab, nl, none) when the separator itself is whitespace.',
        returns: 'The joined items.',
        exampleUsage: ['{{join::, ::a::b::c}}', '{{join::nl::first::second}}'],
        handler: ({ unnamedArgs, list }) => {
            const raw = unnamedArgs[0];
            const separator = raw === undefined || String(raw).trim() === '' ? ', ' : decodeSeparator(String(raw));
            return (list ?? []).filter(item => item !== '').join(separator);
        },
    });

    // ---- regex ---------------------------------------------------------------
    MacroRegistry.registerMacro('regex', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'pattern', description: 'Regular expression pattern (no delimiters).' },
            { name: 'replacement', description: 'Replacement text; $1, $2 refer to capture groups.' },
            { name: 'text', description: 'Source text (or pass it as scoped content).', optional: true },
            { name: 'flags', description: 'Regex flags (default "g").', optional: true },
        ],
        acceptsScoped: true,
        description: 'Regex replacement. {{regex::\\s+::_ }} collapses whitespace, {{regex::(\\w+) (\\w+)::$2 $1}} swaps two words. Runs synchronously in the page — keep patterns simple, and prefer a runtime regex script for anything expensive.',
        returns: 'The text with the pattern replaced (the original text when the pattern is invalid).',
        exampleUsage: ['{{regex::\\s+::_::a   b}}', '{{regex::\\d+::X}}room 12{{/regex}}'],
        handler: ctx => {
            const pattern = argOf(ctx, 0);
            const replacement = argOf(ctx, 1);
            const text = textOf(ctx, 2);
            const flags = argOf(ctx, 3) || 'g';
            if (pattern === '') return text;
            try {
                return text.replace(new RegExp(pattern, flags), replacement);
            } catch (error) {
                ctx.warn(`{{regex}} invalid pattern "${pattern}": ${error?.message ?? error}`);
                return text;
            }
        },
    });
}
