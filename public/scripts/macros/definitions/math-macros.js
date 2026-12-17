/**
 * Math helpers: {{calc}} plus min/max/clamp/abs/floor/ceil/mod/round.
 *
 * {{calc}} is a hand-written recursive-descent evaluator — no eval(), no
 * Function(), nothing that can be talked into running JavaScript. The grammar
 * is tiny and closed:
 *
 *   expr    := term (('+' | '-') term)*
 *   term    := unary (('*' | '/' | '%') unary)*
 *   unary   := ('-' | '+') unary | power
 *   power   := primary ('^' unary)?          // right-associative
 *   primary := number | constant | ident '(' args ')' | '(' expr ')'
 *
 * Constants: pi, e, tau. Functions: abs, ceil, floor, round(x[, places]),
 * sqrt, pow(a, b), min(...), max(...).
 *
 * Guards: the expression is capped at 2000 characters and recursion at 100
 * levels, so `((((...))))` from a user prompt cannot blow the JS stack. Any
 * error (bad token, wrong arity, unknown function) is reported through the
 * engine's runtime warning and yields "0" rather than a partial result.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { formatNumber, parseNumber } from '../engine/MacroValueUtils.js';

const MAX_EXPRESSION_LENGTH = 2000;
const MAX_CALC_DEPTH = 100;

const CONSTANTS = Object.freeze({
    pi: Math.PI,
    e: Math.E,
    tau: Math.PI * 2,
});

/** name → { min, max, fn } */
const FUNCTIONS = Object.freeze({
    abs: { min: 1, max: 1, fn: a => Math.abs(a[0]) },
    floor: { min: 1, max: 1, fn: a => Math.floor(a[0]) },
    ceil: { min: 1, max: 1, fn: a => Math.ceil(a[0]) },
    trunc: { min: 1, max: 1, fn: a => Math.trunc(a[0]) },
    sqrt: { min: 1, max: 1, fn: a => Math.sqrt(a[0]) },
    round: {
        min: 1,
        max: 2,
        fn: a => {
            const places = Math.max(0, Math.min(12, Math.trunc(a[1] ?? 0)));
            const factor = Math.pow(10, places);
            return Math.round(a[0] * factor) / factor;
        },
    },
    pow: { min: 2, max: 2, fn: a => Math.pow(a[0], a[1]) },
    min: { min: 1, max: Infinity, fn: a => Math.min(...a) },
    max: { min: 1, max: Infinity, fn: a => Math.max(...a) },
});

/**
 * Splits an expression into tokens.
 *
 * @param {string} source
 * @returns {{ type: 'number' | 'op' | 'lparen' | 'rparen' | 'comma' | 'ident', value: string, pos: number }[]}
 */
function tokenize(source) {
    /** @type {{ type: any, value: string, pos: number }[]} */
    const tokens = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (/[0-9.]/.test(ch)) {
            const start = i;
            let dots = 0;
            while (i < source.length && /[0-9.]/.test(source[i])) {
                if (source[i] === '.' && ++dots > 1) throw new Error(`malformed number at position ${start + 1}`);
                i++;
            }
            const text = source.slice(start, i);
            if (text === '.' || Number.isNaN(Number(text))) throw new Error(`malformed number at position ${start + 1}`);
            tokens.push({ type: 'number', value: text, pos: start });
            continue;
        }
        if (/[a-zA-Z_]/.test(ch)) {
            const start = i;
            while (i < source.length && /[a-zA-Z0-9_]/.test(source[i])) i++;
            tokens.push({ type: 'ident', value: source.slice(start, i), pos: start });
            continue;
        }
        if ('+-*/%^'.includes(ch)) {
            tokens.push({ type: 'op', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === '(') {
            tokens.push({ type: 'lparen', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === ')') {
            tokens.push({ type: 'rparen', value: ch, pos: i });
            i++;
            continue;
        }
        if (ch === ',') {
            tokens.push({ type: 'comma', value: ch, pos: i });
            i++;
            continue;
        }
        throw new Error(`unexpected character "${ch}" at position ${i + 1}`);
    }
    return tokens;
}

/**
 * Evaluates an arithmetic expression. Throws on malformed input; the caller
 * converts that into a warning plus "0".
 *
 * @param {string} expression
 * @returns {number}
 */
function evaluateExpression(expression) {
    const source = String(expression ?? '').trim();
    if (source === '') return 0;
    if (source.length > MAX_EXPRESSION_LENGTH) {
        throw new Error(`expression too long (${source.length} chars, max ${MAX_EXPRESSION_LENGTH})`);
    }

    const tokens = tokenize(source);
    if (tokens.length === 0) return 0;

    let index = 0;
    let depth = 0;

    /** @param {any} token */
    const describe = token => (token ? `"${token.value}" at position ${token.pos + 1}` : 'end of expression');

    function enter() {
        if (++depth > MAX_CALC_DEPTH) throw new Error('expression nested too deeply');
    }

    function parseExpression() {
        enter();
        try {
            let value = parseTerm();
            while (index < tokens.length && tokens[index].type === 'op' && (tokens[index].value === '+' || tokens[index].value === '-')) {
                const op = tokens[index++].value;
                const right = parseTerm();
                value = op === '+' ? value + right : value - right;
            }
            return value;
        } finally {
            depth--;
        }
    }

    function parseTerm() {
        enter();
        try {
            let value = parseUnary();
            while (index < tokens.length && tokens[index].type === 'op' && '*/%'.includes(tokens[index].value)) {
                const op = tokens[index++].value;
                const right = parseUnary();
                if (op === '*') value *= right;
                else if (op === '/') value /= right;
                else value %= right;
            }
            return value;
        } finally {
            depth--;
        }
    }

    function parseUnary() {
        enter();
        try {
            const token = tokens[index];
            if (token && token.type === 'op' && (token.value === '-' || token.value === '+')) {
                index++;
                const value = parseUnary();
                return token.value === '-' ? -value : value;
            }
            return parsePower();
        } finally {
            depth--;
        }
    }

    function parsePower() {
        enter();
        try {
            const base = parsePrimary();
            const token = tokens[index];
            if (token && token.type === 'op' && token.value === '^') {
                index++;
                // Right-associative, and the exponent may itself be negated.
                return Math.pow(base, parseUnary());
            }
            return base;
        } finally {
            depth--;
        }
    }

    function parsePrimary() {
        enter();
        try {
            const token = tokens[index];
            if (!token) throw new Error('unexpected end of expression');

            if (token.type === 'number') {
                index++;
                return parseFloat(token.value);
            }

            if (token.type === 'lparen') {
                index++;
                const value = parseExpression();
                const closing = tokens[index];
                if (!closing || closing.type !== 'rparen') throw new Error(`missing ")" for group starting at position ${token.pos + 1}`);
                index++;
                return value;
            }

            if (token.type === 'ident') {
                index++;
                const name = token.value.toLowerCase();
                const next = tokens[index];

                if (next && next.type === 'lparen') {
                    index++;
                    const args = [];
                    if (tokens[index] && tokens[index].type === 'rparen') {
                        index++;
                    } else {
                        for (;;) {
                            args.push(parseExpression());
                            const separator = tokens[index];
                            if (separator && separator.type === 'comma') {
                                index++;
                                continue;
                            }
                            if (separator && separator.type === 'rparen') {
                                index++;
                                break;
                            }
                            throw new Error(`expected "," or ")" in ${name}() call, got ${describe(separator)}`);
                        }
                    }
                    const fn = FUNCTIONS[name];
                    if (!fn) throw new Error(`unknown function "${token.value}"`);
                    if (args.length < fn.min || args.length > fn.max) {
                        const expected = fn.min === fn.max ? `${fn.min}` : (fn.max === Infinity ? `at least ${fn.min}` : `${fn.min}-${fn.max}`);
                        throw new Error(`${token.value}() takes ${expected} argument(s), got ${args.length}`);
                    }
                    return fn.fn(args);
                }

                if (Object.prototype.hasOwnProperty.call(CONSTANTS, name)) return CONSTANTS[name];
                throw new Error(`unknown name "${token.value}"`);
            }

            throw new Error(`unexpected ${describe(token)}`);
        } finally {
            depth--;
        }
    }

    const result = parseExpression();
    if (index < tokens.length) throw new Error(`unexpected ${describe(tokens[index])}`);
    return result;
}

/** Registers the math helper family. */
export function registerMathMacros() {
    MacroRegistry.registerMacro('calc', {
        category: MacroCategory.MISC,
        unnamedArgs: [{ name: 'expression', description: 'Arithmetic expression: numbers, + - * / % ^, parentheses, functions (abs, ceil, floor, round, trunc, sqrt, pow, min, max) and constants (pi, e, tau).' }],
        description: 'Evaluate an arithmetic expression safely (no eval). Supports + - * / % ^, parentheses, unary minus, round(x, places), min/max/abs/sqrt/pow and pi/e/tau.',
        returns: 'The numeric result (rounded to 6 decimals), or "0" on an invalid expression.',
        returnType: 'number',
        exampleUsage: [
            '{{calc::(2 + 3) * 4}}',
            '{{calc::round(2 ^ 10 / 3, 2)}}',
            '{{setvar::gold::{{calc::{{getvar::gold}} + 25}}}}',
        ],
        aliases: [
            { alias: 'math', visible: false },
            { alias: 'evaluate', visible: false },
        ],
        handler: ({ unnamedArgs, warn }) => {
            try {
                return formatNumber(evaluateExpression(String(unnamedArgs[0] ?? '')));
            } catch (error) {
                warn(`{{calc}}: ${error?.message ?? error}`);
                return '0';
            }
        },
    });

    const registerListReduction = (name, description, reduce) => MacroRegistry.registerMacro(name, {
        category: MacroCategory.MISC,
        unnamedArgs: [],
        list: true,
        description,
        returns: 'A number, or "0" when no argument is numeric.',
        returnType: 'number',
        exampleUsage: [`{{${name}::3::7::2}}`],
        handler: ({ unnamedArgs, list, warn }) => {
            const numbers = [...(list ?? []), ...(unnamedArgs ?? [])]
                .flatMap(arg => String(arg ?? '').split(/[,\s]+/))
                .map(parseNumber)
                .filter(Number.isFinite);
            if (numbers.length === 0) {
                warn(`{{${name}}} needs at least one number`);
                return '0';
            }
            return formatNumber(reduce(numbers));
        },
    });

    registerListReduction('min', 'Return the smallest of the numeric arguments (comma- or argument-separated).', nums => Math.min(...nums));
    registerListReduction('max', 'Return the largest of the numeric arguments (comma- or argument-separated).', nums => Math.max(...nums));

    MacroRegistry.registerMacro('clamp', {
        category: MacroCategory.MISC,
        unnamedArgs: [
            { name: 'value', description: 'Value to clamp.' },
            { name: 'min', description: 'Lower bound.' },
            { name: 'max', description: 'Upper bound.' },
        ],
        description: 'Clamp a number into [min, max]. Falls back to 0 when a bound is not numeric.',
        returns: 'The clamped number.',
        returnType: 'number',
        exampleUsage: ['{{clamp::{{getvar::hp}}::0::100}}'],
        handler: ({ unnamedArgs, warn }) => {
            const value = parseNumber(unnamedArgs[0]);
            const lo = parseNumber(unnamedArgs[1]);
            const hi = parseNumber(unnamedArgs[2]);
            if (!Number.isFinite(value) || !Number.isFinite(lo) || !Number.isFinite(hi)) {
                warn('{{clamp}} needs three numbers: value, min, max');
                return '0';
            }
            const min = Math.min(lo, hi);
            const max = Math.max(lo, hi);
            return formatNumber(Math.min(Math.max(value, min), max));
        },
    });

    const registerUnary = (name, description, apply) => MacroRegistry.registerMacro(name, {
        category: MacroCategory.MISC,
        unnamedArgs: [{ name: 'value', description: 'Number.' }],
        description,
        returns: 'The result as a number (non-numeric input counts as 0).',
        returnType: 'number',
        exampleUsage: [`{{${name}::7.5}}`],
        handler: ({ unnamedArgs }) => {
            const n = parseNumber(unnamedArgs[0]);
            return formatNumber(apply(Number.isFinite(n) ? n : 0));
        },
    });

    registerUnary('abs', 'Absolute value of a number.', Math.abs);
    registerUnary('floor', 'Round down to the nearest integer.', Math.floor);
    registerUnary('ceil', 'Round up to the nearest integer.', Math.ceil);

    MacroRegistry.registerMacro('mod', {
        category: MacroCategory.MISC,
        unnamedArgs: [
            { name: 'a', description: 'Dividend.' },
            { name: 'b', description: 'Divisor.' },
        ],
        description: 'Remainder of a / b. Returns "0" when the divisor is 0.',
        returns: 'The remainder as a number.',
        returnType: 'number',
        exampleUsage: ['{{mod::17::5}}'],
        aliases: [{ alias: 'remainder', visible: false }],
        handler: ({ unnamedArgs, warn }) => {
            const a = parseNumber(unnamedArgs[0]);
            const b = parseNumber(unnamedArgs[1]);
            if (!Number.isFinite(a) || !Number.isFinite(b)) {
                warn('{{mod}} needs two numbers');
                return '0';
            }
            if (b === 0) {
                warn('{{mod}} divisor is 0');
                return '0';
            }
            return formatNumber(a % b);
        },
    });

    MacroRegistry.registerMacro('round', {
        category: MacroCategory.MISC,
        unnamedArgs: [
            { name: 'value', description: 'Number to round.' },
            { name: 'decimals', description: 'Decimal places (default 0).', optional: true },
        ],
        description: 'Round a number to N decimal places (default 0).',
        returns: 'The rounded number.',
        returnType: 'number',
        exampleUsage: ['{{round::3.14159::2}}', '{{round::{{calc::10 / 3}}}}'],
        handler: ({ unnamedArgs }) => {
            const value = parseNumber(unnamedArgs[0]);
            const raw = unnamedArgs[1];
            const decimals = raw === undefined || String(raw).trim() === ''
                ? 0
                : Math.max(0, Math.min(12, Math.trunc(parseNumber(raw) || 0)));
            const n = Number.isFinite(value) ? value : 0;
            const factor = Math.pow(10, decimals);
            return formatNumber(Math.round(n * factor) / factor);
        },
    });
}
