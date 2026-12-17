/**
 * Small value helpers shared by the helper macro families (logic, math,
 * strings, lists).
 *
 * Pure functions only — no SillyTavern imports — so the modules that use them
 * stay testable in the Node harness.
 */

/** Hard ceiling on items a list-returning macro may emit. */
export const MAX_LIST_ITEMS = 1000;

/**
 * Parses a value as a finite number. Returns NaN when it is not one, so
 * callers can filter with Number.isFinite().
 *
 * @param {any} value
 * @returns {number}
 */
export function parseNumber(value) {
    const text = String(value ?? '').trim();
    if (text === '') return NaN;
    const n = Number(text);
    return Number.isFinite(n) ? n : NaN;
}

/**
 * Formats a number for macro output: integers verbatim, decimals rounded to
 * 6 places so binary floating-point noise (0.1 + 0.2) never leaks into a
 * prompt. Non-finite results collapse to "0".
 *
 * @param {number} n
 * @returns {string}
 */
export function formatNumber(n) {
    if (!Number.isFinite(n)) return '0';
    if (Number.isInteger(n)) return String(n);
    return String(parseFloat(n.toFixed(6)));
}

/**
 * Splits a delimited string into trimmed, non-empty items.
 *
 * @param {string} value
 * @param {string} [delimiter]
 * @returns {string[]}
 */
export function parseList(value, delimiter = ',') {
    if (typeof value !== 'string' || value.trim() === '') return [];
    const parts = delimiter === '' ? [value] : value.split(delimiter);
    return parts.map(part => part.trim()).filter(part => part !== '');
}

/**
 * @param {string[]} items
 * @returns {string}
 */
export function formatList(items) {
    return items.join(', ');
}

/**
 * Parses list items as finite numbers, dropping anything non-numeric.
 *
 * @param {string[]} items
 * @returns {number[]}
 */
export function toNumbers(items) {
    const out = [];
    for (const item of items) {
        const n = parseNumber(item);
        if (Number.isFinite(n)) out.push(n);
    }
    return out;
}

/**
 * Decodes a named or escaped separator.
 *
 * ST's macro parser trims whitespace around every argument before the handler
 * sees it, so a literal separator like `::, ::` or `:: ::` arrives empty. To
 * make whitespace separators expressible at all, a few names are recognised
 * (`space`, `tab`, `nl`/`newline`, `none`) and `\n` / `\t` escapes are decoded.
 *
 * @param {string} value
 * @returns {string}
 */
export function decodeSeparator(value) {
    const raw = String(value ?? '');
    switch (raw.trim().toLowerCase()) {
        case 'space': return ' ';
        case 'tab': return '\t';
        case 'nl':
        case 'newline': return '\n';
        case 'none': return '';
        default: break;
    }
    return raw.replace(/\\([nt])/g, (_, ch) => (ch === 'n' ? '\n' : '\t'));
}
