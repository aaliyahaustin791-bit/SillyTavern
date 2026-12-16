/**
 * Shared condition evaluation for macros that branch on truthiness.
 *
 * Single source of truth used by {{if}}, {{unless}} and the predicate-style
 * helpers so a predicate behaves exactly like an {{if}} condition: the same
 * comparison operators, the same `!` negation, the same `.var` / `$var`
 * shorthand fallback, and the same falsy set.
 *
 * This module is pure (no SillyTavern imports) so it can be reused by
 * definition modules and by tests.
 */

// Order matters: we scan for the *leftmost* operator and prefer the longest
// match at that position, so ">=" beats ">" when both could apply.
const COMPARISON_OPERATORS = ['==', '!=', '>=', '<=', '>', '<'];

/**
 * Values that mean "false" when they are the whole condition (case-insensitive).
 * "no"/"off" are included because boolean-ish macros emit them, and
 * "null"/"undefined" because that is what missing values stringify to.
 */
const FALSY_WORDS = new Set(['0', 'false', 'null', 'undefined', 'no', 'off']);

/**
 * Finds the first comparison operator in a condition string.
 * Linear scan (no regex) so user-supplied values cannot trigger pathological
 * backtracking.
 *
 * @param {string} value
 * @returns {{ op: string, index: number } | null}
 */
function findComparisonOperator(value) {
    let bestIndex = -1;
    /** @type {string | null} */
    let bestOp = null;
    for (const op of COMPARISON_OPERATORS) {
        const index = value.indexOf(op);
        if (index === -1) continue;
        if (bestIndex === -1 || index < bestIndex || (index === bestIndex && op.length > (bestOp?.length ?? 0))) {
            bestIndex = index;
            bestOp = op;
        }
    }
    return bestOp ? { op: bestOp, index: bestIndex } : null;
}

/**
 * Truthiness of a resolved condition string, including comparison operators.
 * Does not handle `!` negation or shorthand resolution — see
 * {@link evaluateMacroCondition} for the full pipeline.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isConditionTruthy(value) {
    if (typeof value !== 'string') {
        value = String(value ?? '');
    }

    // Unresolved macros (kept as {{name}} by the engine) mean the value could
    // not be determined — treat the whole condition as falsy rather than
    // branching on macro syntax.
    if (value.includes('{{') && value.includes('}}')) {
        return false;
    }

    const found = findComparisonOperator(value);
    if (found) {
        const left = value.slice(0, found.index).trim();
        const right = value.slice(found.index + found.op.length).trim();

        const leftNum = parseFloat(left);
        const rightNum = parseFloat(right);
        const bothNumeric = !isNaN(leftNum) && !isNaN(rightNum);

        switch (found.op) {
            case '==':
                return bothNumeric ? leftNum === rightNum : left === right;
            case '!=':
                return bothNumeric ? leftNum !== rightNum : left !== right;
            case '>':
                return bothNumeric ? leftNum > rightNum : left > right;
            case '>=':
                return bothNumeric ? leftNum >= rightNum : left >= right;
            case '<':
                return bothNumeric ? leftNum < rightNum : left < right;
            case '<=':
                return bothNumeric ? leftNum <= rightNum : left <= right;
        }
    }

    const trimmed = value.trim();
    if (!trimmed) return false;
    return !FALSY_WORDS.has(trimmed.toLowerCase());
}

/**
 * Resolves `.varName` / `$varName` shorthands left in a condition string.
 * Used as a fallback when the lexer could not expand the shorthand (for
 * example right after `!`, or inside a space-separated condition).
 *
 * @param {string} condition
 * @param {{ local?: { get: (k: string) => any }, global?: { get: (k: string) => any } }} variables
 * @returns {string}
 */
export function resolveInlineShorthands(condition, variables) {
    return condition
        .replace(/(^|\s)\.([a-zA-Z][\w-]*)/g, (_, pre, name) => pre + readVar(variables?.local, name))
        .replace(/(^|\s)\$([a-zA-Z][\w-]*)/g, (_, pre, name) => pre + readVar(variables?.global, name));
}

/**
 * @param {{ get: (k: string) => any } | undefined} store
 * @param {string} name
 * @returns {string}
 */
function readVar(store, name) {
    try {
        const value = store?.get?.(name);
        return value === undefined || value === null ? '' : String(value);
    } catch {
        return '';
    }
}

/**
 * Full condition pipeline: strip a leading `!` (negation), resolve any leftover
 * variable shorthands, then evaluate truthiness. The input should already have
 * its nested macros resolved by the caller.
 *
 * @param {string} condition
 * @param {{ local?: { get: (k: string) => any }, global?: { get: (k: string) => any } }} variables
 * @returns {boolean}
 */
export function evaluateMacroCondition(condition, variables) {
    let c = String(condition ?? '').trim();
    let negate = false;
    if (c.startsWith('!')) {
        negate = true;
        c = c.slice(1).trim();
    }
    c = resolveInlineShorthands(c, variables);
    const truthy = isConditionTruthy(c);
    return negate ? !truthy : truthy;
}
