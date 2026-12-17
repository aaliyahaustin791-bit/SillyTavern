/**
 * List algebra: query and reshape comma-separated lists.
 *
 * The family round-trips: every list-returning macro emits a clean
 * "a, b, c" string, so results feed straight into {{foreach}}, {{map}},
 * {{filter}} and back into another list macro — useful for keeping lists in
 * variables without remembering the exact spacing.
 *
 * Input items are split on commas, trimmed, and blanks dropped — the same
 * treatment the iteration family applies to its list argument.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import {
    MAX_LIST_ITEMS,
    formatList,
    formatNumber,
    parseList,
    parseNumber,
    toNumbers,
} from '../engine/MacroValueUtils.js';

/** @param {string} list @returns {string[]} */
const items = list => parseList(list);

/** Registers the list helper family. */
export function registerListMacros() {
    MacroRegistry.registerMacro('range', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'start_or_end', description: 'End value for the one-argument form (1..N), or the start value when an end is also given.' },
            { name: 'end', description: 'End value, inclusive.', optional: true },
            { name: 'step', description: 'Step size (default 1). Counting down is chosen from start > end; the step only sets the magnitude.', optional: true },
        ],
        description: 'Generate a numeric sequence. {{range::5}} → 1, 2, 3, 4, 5 · {{range::3::7}} → 3, 4, 5, 6, 7 · {{range::10::1::3}} → 10, 7, 4, 1.',
        returns: 'A comma-separated list of numbers (capped at 1000 items).',
        exampleUsage: ['{{range::5}}', '{{range::2::10::2}}', '{{foreach::{{range::5}}::n}}[{{.n}}]{{/foreach}}'],
        handler: ({ unnamedArgs, warn }) => {
            const single = unnamedArgs.length <= 1;
            const start = single ? 1 : Number.parseInt(String(unnamedArgs[0] ?? ''), 10);
            const end = single
                ? Number.parseInt(String(unnamedArgs[0] ?? ''), 10)
                : Number.parseInt(String(unnamedArgs[1] ?? ''), 10);
            if (!Number.isFinite(start) || !Number.isFinite(end)) {
                warn('{{range}} needs a numeric end (and optional start/step)');
                return '';
            }

            // Direction comes from start vs end (so a countdown never needs a
            // negative step); an explicit step contributes its magnitude only,
            // which also means an inverted sign can't spin forever.
            let step = unnamedArgs[2] === undefined ? NaN : Math.abs(Number.parseInt(String(unnamedArgs[2]), 10));
            if (!Number.isFinite(step) || step === 0) step = 1;
            if (!single && end < start) step = -step;

            const out = [];
            if (step > 0) {
                for (let value = start; value <= end && out.length < MAX_LIST_ITEMS; value += step) out.push(value);
            } else {
                for (let value = start; value >= end && out.length < MAX_LIST_ITEMS; value += step) out.push(value);
            }
            if (out.length >= MAX_LIST_ITEMS) warn(`{{range}} capped at ${MAX_LIST_ITEMS} items`);
            return formatList(out.map(String));
        },
    });

    // ---- list queries --------------------------------------------------------
    MacroRegistry.registerMacro('count', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'Number of items in a comma-separated list (blanks ignored).',
        returns: 'The item count as an integer.',
        returnType: 'integer',
        exampleUsage: ['{{count::a, b, c}}'],
        aliases: [
            { alias: 'listLength', visible: false },
            { alias: 'list_count', visible: false },
        ],
        handler: ({ unnamedArgs }) => String(items(String(unnamedArgs[0] ?? '')).length),
    });

    MacroRegistry.registerMacro('includes', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'list', description: 'Comma-separated list.' },
            { name: 'item', description: 'Exact item to look for (whole item, case-sensitive).' },
        ],
        description: 'Membership test: "true" when the list contains the item as a whole item, else "". Usable as an {{if}} condition.',
        returns: '"true" or an empty string.',
        returnType: 'boolean',
        exampleUsage: ['{{if {{includes::sword,shield,rope::shield}}}}armed{{/if}}'],
        aliases: [
            { alias: 'contains', visible: false },
            { alias: 'inList', visible: false },
        ],
        handler: ({ unnamedArgs }) => {
            const needle = String(unnamedArgs[1] ?? '').trim();
            return items(String(unnamedArgs[0] ?? '')).includes(needle) ? 'true' : '';
        },
    });

    MacroRegistry.registerMacro('nth', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'list', description: 'Comma-separated list.' },
            { name: 'index', description: '0-based index; negative counts from the end.' },
        ],
        description: 'Item at an index (negative counts from the end). Returns "" when out of range.',
        returns: 'The selected item or an empty string.',
        exampleUsage: ['{{nth::a, b, c::1}}', '{{nth::a, b, c::-1}}'],
        aliases: [{ alias: 'at', visible: false }],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            const index = Number.parseInt(String(unnamedArgs[1] ?? ''), 10);
            if (!Number.isFinite(index)) return '';
            return all[index < 0 ? all.length + index : index] ?? '';
        },
    });

    MacroRegistry.registerMacro('first', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'First item of a list (empty when the list is empty).',
        returns: 'The first item or an empty string.',
        exampleUsage: ['{{first::a, b, c}}'],
        handler: ({ unnamedArgs }) => items(String(unnamedArgs[0] ?? ''))[0] ?? '',
    });

    MacroRegistry.registerMacro('last', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'Last item of a list (empty when the list is empty).',
        returns: 'The last item or an empty string.',
        exampleUsage: ['{{last::a, b, c}}'],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            return all[all.length - 1] ?? '';
        },
    });

    // ---- sublists ------------------------------------------------------------
    MacroRegistry.registerMacro('slice', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'list', description: 'Comma-separated list.' },
            { name: 'start', description: 'Start index (0-based; negative counts from the end).' },
            { name: 'end', description: 'End index, exclusive (default: through the end).', optional: true },
        ],
        description: 'Sublist from start to end (end exclusive). {{slice::a, b, c, d::1::3}} → b, c · {{slice::a, b, c, d::-2}} → c, d.',
        returns: 'A comma-separated sublist.',
        exampleUsage: ['{{slice::a, b, c, d::1::3}}', '{{slice::a, b, c, d::-2}}'],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            const start = Number.parseInt(String(unnamedArgs[1] ?? '0'), 10) || 0;
            const endRaw = unnamedArgs[2];
            const hasEnd = endRaw !== undefined && String(endRaw).trim() !== '';
            const end = hasEnd ? Number.parseInt(String(endRaw), 10) : NaN;
            const out = Number.isFinite(end) ? all.slice(start, end) : all.slice(start);
            return formatList(out);
        },
    });

    MacroRegistry.registerMacro('take', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'list', description: 'Comma-separated list.' },
            { name: 'n', description: 'How many items; a negative N takes the last |N| items.' },
        ],
        description: 'First N items of a list (negative N takes the last |N| items).',
        returns: 'A comma-separated list.',
        exampleUsage: ['{{take::a, b, c, d::2}}', '{{take::a, b, c, d::-1}}'],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            const n = Number.parseInt(String(unnamedArgs[1] ?? '0'), 10) || 0;
            return formatList(n >= 0 ? all.slice(0, n) : all.slice(n));
        },
    });

    // ---- ordering and hygiene ------------------------------------------------
    MacroRegistry.registerMacro('sort', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'list', description: 'Comma-separated list.' },
            { name: 'direction', description: '"asc" (default) or "desc".', optional: true },
        ],
        description: 'Sort a list — numerically when every item is a number, otherwise alphabetically. Pass "desc" to reverse the order.',
        returns: 'The sorted comma-separated list.',
        exampleUsage: ['{{sort::10, 2, 1}}', '{{sort::b, a, c::desc}}'],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            const direction = String(unnamedArgs[1] ?? '').trim().toLowerCase();
            const allNumeric = all.length > 0 && all.every(item => Number.isFinite(parseNumber(item)));
            const sorted = [...all].sort(allNumeric
                ? (a, b) => parseNumber(a) - parseNumber(b)
                : (a, b) => a.localeCompare(b));
            if (direction === 'desc' || direction === 'descending' || direction === 'reverse') sorted.reverse();
            return formatList(sorted);
        },
    });

    MacroRegistry.registerMacro('unique', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'Remove duplicate items, keeping first-seen order.',
        returns: 'The deduplicated comma-separated list.',
        exampleUsage: ['{{unique::a, b, a, c, b}}'],
        aliases: [
            { alias: 'dedupe', visible: false },
            { alias: 'distinct', visible: false },
        ],
        handler: ({ unnamedArgs }) => formatList([...new Set(items(String(unnamedArgs[0] ?? '')))]),
    });

    MacroRegistry.registerMacro('reverseList', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'Reverse the order of a list\'s items. (Use {{reverse}} to reverse the characters of one string.)',
        returns: 'The reversed comma-separated list.',
        exampleUsage: ['{{reverseList::a, b, c}}'],
        aliases: [{ alias: 'reverse_list', visible: false }],
        handler: ({ unnamedArgs }) => formatList([...items(String(unnamedArgs[0] ?? ''))].reverse()),
    });

    MacroRegistry.registerMacro('shuffle', {
        category: MacroCategory.RANDOM,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list.' }],
        description: 'Randomly reorder a list\'s items (Fisher-Yates; non-deterministic, so re-rolls on each evaluation).',
        returns: 'The shuffled comma-separated list.',
        exampleUsage: ['{{shuffle::a, b, c, d}}'],
        handler: ({ unnamedArgs }) => {
            const all = items(String(unnamedArgs[0] ?? ''));
            for (let i = all.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [all[i], all[j]] = [all[j], all[i]];
            }
            return formatList(all);
        },
    });

    // ---- numeric reductions --------------------------------------------------
    MacroRegistry.registerMacro('sum', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list of numbers.' }],
        description: 'Sum the numeric items of a list (non-numbers ignored). 0 for an empty list.',
        returns: 'The sum as a number.',
        returnType: 'number',
        exampleUsage: ['{{sum::1, 2, 3.5}}'],
        handler: ({ unnamedArgs }) => formatNumber(toNumbers(items(String(unnamedArgs[0] ?? ''))).reduce((a, b) => a + b, 0)),
    });

    MacroRegistry.registerMacro('avg', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list of numbers.' }],
        description: 'Mean of the numeric items of a list. Returns "" when there are no numbers.',
        returns: 'The average as a number, or an empty string.',
        returnType: 'number',
        exampleUsage: ['{{avg::2, 4, 6}}'],
        aliases: [
            { alias: 'mean', visible: false },
            { alias: 'average', visible: false },
        ],
        handler: ({ unnamedArgs }) => {
            const nums = toNumbers(items(String(unnamedArgs[0] ?? '')));
            if (nums.length === 0) return '';
            return formatNumber(nums.reduce((a, b) => a + b, 0) / nums.length);
        },
    });

    MacroRegistry.registerMacro('listMax', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list of numbers.' }],
        description: 'Largest numeric item of a list. Returns "" when there are no numbers.',
        returns: 'The largest number, or an empty string.',
        returnType: 'number',
        exampleUsage: ['{{listMax::3, 9, 4}}'],
        aliases: [{ alias: 'list_max', visible: false }],
        handler: ({ unnamedArgs }) => {
            const nums = toNumbers(items(String(unnamedArgs[0] ?? '')));
            return nums.length === 0 ? '' : formatNumber(Math.max(...nums));
        },
    });

    MacroRegistry.registerMacro('listMin', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [{ name: 'list', description: 'Comma-separated list of numbers.' }],
        description: 'Smallest numeric item of a list. Returns "" when there are no numbers.',
        returns: 'The smallest number, or an empty string.',
        returnType: 'number',
        exampleUsage: ['{{listMin::3, 9, 4}}'],
        aliases: [{ alias: 'list_min', visible: false }],
        handler: ({ unnamedArgs }) => {
            const nums = toNumbers(items(String(unnamedArgs[0] ?? '')));
            return nums.length === 0 ? '' : formatNumber(Math.min(...nums));
        },
    });
}

