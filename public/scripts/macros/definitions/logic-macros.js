/**
 * Logic helpers: boolean combinators, type/emptiness tests, string predicates
 * and numeric comparisons.
 *
 * Every predicate returns "true" or an empty string — the exact convention
 * {{if}} and {{unless}} already treat as truthy/falsy — so they can be dropped
 * straight into a condition: {{if {{gt::{{getvar::hp}}::0}}}}...{{/if}}.
 *
 * Truthiness for {{and}} / {{or}} / {{not}} goes through the shared
 * MacroConditions evaluator, so comparisons work inside them too
 * ({{and::{{.hp > 0}}::{{.has_key}}}}). All macros here are non-delayed:
 * arguments arrive already resolved by the engine.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { isConditionTruthy, resolveInlineShorthands } from '../engine/MacroConditions.js';

/** @returns {{ local?: any, global?: any }} */
function getVariableStores() {
    try {
        const context = SillyTavern.getContext();
        return { local: context.variables.local, global: context.variables.global };
    } catch {
        return {};
    }
}

/**
 * Truthiness of an already-resolved value, using the same rules as {{if}}.
 *
 * @param {any} value
 * @returns {boolean}
 */
function truthy(value) {
    const text = String(value ?? '').trim();
    if (text === '') return false;
    return isConditionTruthy(resolveInlineShorthands(text, getVariableStores()));
}

/** @param {boolean} result */
function bool(result) {
    return result ? 'true' : '';
}

/**
 * Numeric value of both operands, or null when either is not a number.
 *
 * @param {any} a
 * @param {any} b
 * @returns {{ a: number, b: number } | null}
 */
function numericPair(a, b) {
    const na = parseFloat(String(a ?? '').trim());
    const nb = parseFloat(String(b ?? '').trim());
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return null;
    return { a: na, b: nb };
}

/**
 * Registration shim for the fixed-arity boolean predicates, which all take the
 * same (value) or (a, b) shape.
 */
function registerPredicates() {
    /** @param {string} name @param {string} description @param {(ctx: any) => string} test */
    const registerOne = (name, description, test, aliases = []) => {
        MacroRegistry.registerMacro(name, {
            category: MacroCategory.MISC,
            unnamedArgs: [{ name: 'value', description: 'Value to test.' }],
            description,
            returns: '"true" or an empty string.',
            returnType: 'boolean',
            exampleUsage: [`{{${name}::value}}`],
            aliases,
            handler: ctx => test(ctx),
        });
    };

    /** @param {string} name @param {string} description @param {(a: string, b: string) => string} test */
    const registerTwo = (name, description, test, aliases = []) => {
        MacroRegistry.registerMacro(name, {
            category: MacroCategory.MISC,
            unnamedArgs: [
                { name: 'a', description: 'Left value.' },
                { name: 'b', description: 'Right value.' },
            ],
            description,
            returns: '"true" or an empty string.',
            returnType: 'boolean',
            exampleUsage: [`{{${name}::a::b}}`],
            aliases,
            handler: ({ unnamedArgs }) => test(String(unnamedArgs[0] ?? ''), String(unnamedArgs[1] ?? '')),
        });
    };

    // ---- emptiness / type tests -------------------------------------------
    registerOne('empty', 'Returns "true" when the value is exactly empty.', ({ unnamedArgs }) => bool(String(unnamedArgs[0] ?? '') === ''), [
        { alias: 'isEmpty', visible: false },
    ]);
    registerOne('blank', 'Returns "true" when the value is empty or whitespace-only.', ({ unnamedArgs }) => bool(String(unnamedArgs[0] ?? '').trim() === ''), [
        { alias: 'isBlank', visible: false },
    ]);
    registerOne('number', 'Returns "true" when the value is a finite number.', ({ unnamedArgs }) => {
        const text = String(unnamedArgs[0] ?? '').trim();
        return bool(text !== '' && Number.isFinite(Number(text)));
    }, [
        { alias: 'isNumber', visible: false },
        { alias: 'numeric', visible: false },
    ]);
    registerOne('integer', 'Returns "true" when the value is an integer (optional sign, digits only).', ({ unnamedArgs }) => bool(/^[-+]?\d+$/.test(String(unnamedArgs[0] ?? '').trim())), [
        { alias: 'isInteger', visible: false },
        { alias: 'int', visible: false },
    ]);

    // ---- string predicates -------------------------------------------------
    registerTwo('startsWith', 'Returns "true" when text starts with the prefix (case-sensitive).',
        (text, prefix) => bool(text.startsWith(prefix)), [{ alias: 'starts_with', visible: false }]);
    registerTwo('endsWith', 'Returns "true" when text ends with the suffix (case-sensitive).',
        (text, suffix) => bool(text.endsWith(suffix)), [{ alias: 'ends_with', visible: false }]);

    MacroRegistry.registerMacro('matches', {
        category: MacroCategory.MISC,
        unnamedArgs: [
            { name: 'text', description: 'Text to test.' },
            { name: 'pattern', description: 'Regular expression pattern (no delimiters).' },
            { name: 'flags', description: 'Regex flags, e.g. "i" or "iu".', optional: true },
        ],
        description: 'Returns "true" when the text matches a regular expression. {{matches::hello world::^hello}} → true.',
        returns: '"true" or an empty string (also empty on an invalid pattern).',
        returnType: 'boolean',
        exampleUsage: ['{{matches::Hello::^h::i}}'],
        handler: ({ unnamedArgs, warn }) => {
            const text = String(unnamedArgs[0] ?? '');
            const pattern = String(unnamedArgs[1] ?? '');
            const flags = String(unnamedArgs[2] ?? '');
            try {
                return bool(new RegExp(pattern, flags).test(text));
            } catch {
                warn(`{{matches}} invalid pattern: ${pattern}`);
                return '';
            }
        },
    });

    // ---- comparisons -------------------------------------------------------
    // eq / ne are numeric-aware: "5" and "5.0" are equal. The order checks are
    // numeric-only and return "" (not "false") when either side is not a number,
    // so a missing variable can never satisfy {{gt}}.
    registerTwo('eq', 'Equality check, numeric-aware. Returns "true" when a == b.',
        (a, b) => {
            const pair = numericPair(a, b);
            if (pair) return bool(pair.a === pair.b);
            return bool(a.trim() === b.trim());
        });
    registerTwo('ne', 'Inequality check, numeric-aware. Returns "true" when a != b.',
        (a, b) => {
            const pair = numericPair(a, b);
            if (pair) return bool(pair.a !== pair.b);
            return bool(a.trim() !== b.trim());
        });
    registerTwo('gt', 'Greater-than check on numbers. Returns "true" when a > b; "" when either side is not numeric.',
        (a, b) => {
            const pair = numericPair(a, b);
            return bool(pair !== null && pair.a > pair.b);
        });
    registerTwo('gte', 'Greater-or-equal check on numbers. Returns "true" when a >= b; "" when either side is not numeric.',
        (a, b) => {
            const pair = numericPair(a, b);
            return bool(pair !== null && pair.a >= pair.b);
        });
    registerTwo('lt', 'Less-than check on numbers. Returns "true" when a < b; "" when either side is not numeric.',
        (a, b) => {
            const pair = numericPair(a, b);
            return bool(pair !== null && pair.a < pair.b);
        });
    registerTwo('lte', 'Less-or-equal check on numbers. Returns "true" when a <= b; "" when either side is not numeric.',
        (a, b) => {
            const pair = numericPair(a, b);
            return bool(pair !== null && pair.a <= pair.b);
        });
}

/** Registers the boolean/comparison helper family. */
export function registerLogicMacros() {
    // ---- and / or / not ----------------------------------------------------
    MacroRegistry.registerMacro('and', {
        category: MacroCategory.MISC,
        unnamedArgs: [],
        list: { min: 1 },
        description: 'Logical AND over every argument: "true" when ALL are truthy, else "". Arguments follow {{if}} truthiness (comparisons allowed).',
        returns: '"true" or an empty string.',
        returnType: 'boolean',
        exampleUsage: ['{{and::{{.hp > 0}}::{{.has_key}}}}', '{{if {{and::a::b}}}}both{{/if}}'],
        handler: ({ list }) => {
            const terms = list ?? [];
            if (terms.length === 0) return '';
            return bool(terms.every(term => truthy(term)));
        },
    });

    MacroRegistry.registerMacro('or', {
        category: MacroCategory.MISC,
        unnamedArgs: [],
        list: { min: 1 },
        description: 'Logical OR over every argument: "true" when ANY is truthy, else "". Arguments follow {{if}} truthiness (comparisons allowed).',
        returns: '"true" or an empty string.',
        returnType: 'boolean',
        exampleUsage: ['{{or::{{.hp > 0}}::{{.is_undead}}}}'],
        handler: ({ list }) => {
            const terms = list ?? [];
            if (terms.length === 0) return '';
            return bool(terms.some(term => truthy(term)));
        },
    });

    MacroRegistry.registerMacro('not', {
        category: MacroCategory.MISC,
        unnamedArgs: [{ name: 'value', description: 'Value to negate ({{if}} truthiness).' }],
        description: 'Logical NOT: "true" when the argument is falsy, else "".',
        returns: '"true" or an empty string.',
        returnType: 'boolean',
        exampleUsage: ['{{not::{{.has_key}}}}'],
        handler: ({ unnamedArgs }) => bool(!truthy(unnamedArgs[0] ?? '')),
    });

    registerPredicates();
}
