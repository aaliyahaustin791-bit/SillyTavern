/**
 * Control-flow macros: {{if}}, {{unless}}, {{switch}} and their branch
 * delimiters {{elseif}} / {{elif}} / {{else}} / {{case}} / {{default}}.
 *
 * These supersede the single-condition {{if}} that used to live in
 * core-macros.js. Behaviour differences:
 *
 *  - Conditions support comparison operators on arbitrary text
 *    (`{{if::{{getvar::n}} > 5}}`), not just variable shorthand.
 *  - `{{elseif}}` / `{{elif}}` chains, `{{unless}}`, and `{{switch}}` exist.
 *  - Branch delimiters are found by scanning the *raw* body for the source
 *    span of a marker macro; only the selected branch is ever resolved, so
 *    side effects in dead branches do not run.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { MACRO_VARIABLE_SHORTHAND_PATTERN } from '../engine/MacroLexer.js';
import { MacroParser } from '../engine/MacroParser.js';
import { MacroCstWalker } from '../engine/MacroCstWalker.js';
import { isConditionTruthy, resolveInlineShorthands } from '../engine/MacroConditions.js';
import { CASE_MARKER, DEFAULT_MARKER, ELSE_MARKER, ELSEIF_MARKER, readMarkerPayload, withMarkerPayload } from '../engine/MacroMarkers.js';

/** Branch delimiter macro names, per block kind. */
const IF_DELIMITERS = new Set(['elseif', 'elif', 'else']);
const SWITCH_DELIMITERS = new Set(['case', 'default', 'else']);

/**
 * @returns {{ local: any, global: any }} The SillyTavern variable stores.
 */
function getVariableStores() {
    try {
        const context = SillyTavern.getContext();
        return { local: context.variables.local, global: context.variables.global };
    } catch {
        return { local: undefined, global: undefined };
    }
}

/**
 * True when a macro call opens a scope (i.e. expects a closing tag and would
 * therefore hide branch delimiters inside it). Mirrors the walker's own
 * scoped-content arity rule so nesting is counted the same way.
 *
 * @param {{ name: string, argCount: number }} info
 * @returns {boolean}
 */
function isScopedOpener(info) {
    const def = MacroRegistry.getPrimaryMacro(info.name);
    if (!def) {
        // Unknown macro: conservatively assume it opens a scope so delimiters
        // inside it are not attributed to the outer block.
        return true;
    }
    if (def.list) {
        return false;
    }
    const newArgCount = info.argCount + 1;
    return newArgCount >= def.minArgs && newArgCount <= def.maxArgs;
}

/**
 * Scans raw block content for branch delimiters at nesting depth 0.
 *
 * @param {string} content - Raw (unresolved) block body.
 * @param {Set<string>} delimiterNames - Lower-case delimiter macro names to find.
 * @returns {Array<{ name: string, startOffset: number, endOffset: number }>}
 */
function scanDelimiters(content, delimiterNames) {
    const { cst } = MacroParser.parseDocument(content);
    const macroNodes = /** @type {any[]} */ (cst?.children?.macro || []);

    /** @type {Array<{ name: string, startOffset: number, endOffset: number }>} */
    const found = [];
    let depth = 0;

    for (const macroNode of macroNodes) {
        const info = MacroCstWalker.extractMacroInfo(macroNode);
        if (!info) continue;

        if (info.isClosing) {
            depth = Math.max(0, depth - 1);
            continue;
        }

        const nameLower = info.name.toLowerCase();
        if (depth === 0 && delimiterNames.has(nameLower)) {
            found.push({ name: nameLower, startOffset: info.startOffset, endOffset: info.endOffset });
            continue;
        }

        if (isScopedOpener(info)) {
            depth++;
        }
    }

    return found;
}

/**
 * Splits a raw body into branches at the top-level delimiters.
 *
 * @param {string} content - Raw body.
 * @param {Set<string>} delimiterNames
 * @returns {Array<{ kind: string, markerRaw: string | null, body: string }>}
 */
function splitBranches(content, delimiterNames) {
    const markers = scanDelimiters(content, delimiterNames);
    /** @type {Array<{ kind: string, markerRaw: string | null, body: string }>} */
    const branches = [];
    let cursor = 0;

    for (const marker of markers) {
        branches.push({
            // Substitute the delimiter with a no-op so the slice stays accurate:
            // the branch body is everything between the previous delimiter and
            // this one.
            kind: 'branch',
            markerRaw: null,
            body: content.slice(cursor, marker.startOffset),
        });
        branches.push({
            kind: marker.name,
            markerRaw: content.slice(marker.startOffset, marker.endOffset + 1),
            body: '',
        });
        cursor = marker.endOffset + 1;
    }

    branches.push({ kind: 'branch', markerRaw: null, body: content.slice(cursor) });

    // Fold the "branch body" that precedes each delimiter into that delimiter's
    // entry: [{kind:'branch'}, {kind:'elseif'}, ...] becomes
    // [{kind:'first'}, {kind:'elseif', body}, ...].
    /** @type {Array<{ kind: string, markerRaw: string | null, body: string }>} */
    const folded = [];
    let pending = { kind: 'first', markerRaw: null, body: '' };
    for (const entry of branches) {
        if (entry.kind === 'branch') {
            pending.body = entry.body;
            folded.push(pending);
            pending = { kind: 'first', markerRaw: null, body: '' };
        } else {
            pending = { kind: entry.kind, markerRaw: entry.markerRaw, body: '' };
        }
    }
    return folded;
}

/**
 * Resolves a single condition operand / case label into text.
 *
 * Handles exact `.var` / `$var` shorthand, bare macro names (`{{if description}}`),
 * nested macros, and the "value produced by a macro that still contains macros"
 * edge case (one safety re-resolve).
 *
 * @param {{ resolve: (text: string) => string }} ctx
 * @param {string} raw
 * @returns {string}
 */
function resolveTerm(ctx, raw) {
    let text = String(raw ?? '').trim();

    const shorthandRegex = new RegExp(`^([.$])(${MACRO_VARIABLE_SHORTHAND_PATTERN.source})$`);
    const shorthand = text.match(shorthandRegex);

    if (shorthand) {
        const [, prefix, varName] = shorthand;
        const macroName = prefix === '.' ? 'getvar' : 'getglobalvar';
        text = ctx.resolve(`{{${macroName}::${varName}}}`);
    } else {
        const looksLikeMacroCall = text.includes('{{');
        const macroDef = !looksLikeMacroCall ? MacroRegistry.getPrimaryMacro(text) : null;
        if (macroDef && macroDef.minArgs === 0) {
            // Bare macro name: resolve it as a macro, like the old {{if}} did.
            text = ctx.resolve(`{{${text}}}`);
        } else if (looksLikeMacroCall) {
            text = ctx.resolve(text);
        }
        // Plain text (a number, a word, "true") needs no evaluation pass.
    }

    // Safety re-resolve for values produced by macros that contain macros.
    if (text.includes('{{') && text.includes('}}')) {
        const again = ctx.resolve(text);
        if (again !== text) {
            text = again;
        }
    }

    return text;
}

/**
 * Resolves a raw condition string into a boolean.
 *
 * Handles: leading `!` negation, operands via {@link resolveTerm}, and
 * comparison operators / truthiness via the shared condition evaluator.
 *
 * @param {{ resolve: (text: string) => string }} ctx
 * @param {string} rawCondition
 * @returns {boolean}
 */
function testCondition(ctx, rawCondition) {
    let condition = String(rawCondition ?? '').trim();
    let inverted = false;

    if (/^!\s*/.test(condition)) {
        inverted = true;
        condition = condition.replace(/^!\s*/, '');
    }

    // Negation comes from a literal `!` in the source text only — a `!` that
    // arrives from a resolved value (e.g. a variable holding "!hello") is data,
    // not an operator.
    const text = resolveTerm(ctx, condition);
    const truthy = isConditionTruthy(resolveInlineShorthands(text, getVariableStores()));
    return inverted ? !truthy : truthy;
}

/**
 * Resolves the payload carried by a delimiter marker macro by evaluating just
 * that marker's source span. Returns null when the span does not yield the
 * expected marker (e.g. the delimiter was written with broken syntax).
 *
 * @param {{ resolve: (text: string) => string }} ctx
 * @param {string} markerRaw
 * @param {string} markerPrefix
 * @returns {string | null}
 */
function readDelimiterPayload(ctx, markerRaw, markerPrefix) {
    const resolved = ctx.resolve(markerRaw);
    return readMarkerPayload(markerPrefix, resolved);
}

/**
 * Applies the block's final shaping: trims scoped whitespace unless the `#`
 * flag asked to preserve it.
 *
 * @param {{ trimContent: (text: string, options?: { trimIndent?: boolean }) => string }} ctx
 * @param {{ preserveWhitespace: boolean }} flags
 * @param {string} text
 * @returns {string}
 */
function shapeBranch(ctx, flags, text) {
    return flags.preserveWhitespace ? text : ctx.trimContent(text);
}

export function registerControlMacros() {
    MacroRegistry.registerMacro('if', {
        category: MacroCategory.UTILITY,
        description: 'Conditional block with optional elseif chains. Usage: {{if condition}}...{{elseif other}}...{{else}}...{{/if}}. Condition supports comparisons (== != > >= < <=), leading ! negation, variable shorthand (.var / $var / @var), bare macro names, and plain truthiness. Falsy: empty, "false", "off", "0", "no", "null", "undefined". Only the selected branch is evaluated.',
        unnamedArgs: [
            {
                name: 'condition',
                description: 'The condition to evaluate. Prefix with ! to invert. Supports comparisons such as {{if::{{getvar::n}} > 5}}.',
            },
            {
                name: 'content',
                description: 'The content to return if the condition is truthy (usually provided as scoped content). May contain {{elseif}} and {{else}}.',
                optional: true,
            },
        ],
        displayOverride: '{{if cond}}then{{elseif other}}else-if{{else}}other{{/if}}',
        exampleUsage: [
            '{{if description}}# Description\\n{{description}}{{/if}}',
            '{{if .hp > 0}}alive{{else}}down{{/if}}',
            '{{if charVersion == 2.0}}v2{{elseif charVersion == 1.0}}v1{{else}}none{{/if}}',
            '{{if !personality}}No personality defined{{/if}}',
            '{{if {{getvar::n}} >= 5}}big{{else}}small{{/if}}',
            '{{if .score}}scored{{/if}}',
        ],
        returns: 'The content of the first truthy branch, else branch, or an empty string.',
        delayArgResolution: true,
        handler: (ctx) => {
            const { unnamedArgs, flags, resolve } = ctx;
            const rawCondition = unnamedArgs[0] ?? '';
            const rawBody = unnamedArgs[1] ?? '';

            const branches = splitBranches(rawBody, IF_DELIMITERS);
            for (const branch of branches) {
                if (branch.kind === 'first') {
                    if (testCondition(ctx, rawCondition)) {
                        return shapeBranch(ctx, flags, resolve(branch.body));
                    }
                } else if (branch.kind === 'elseif' || branch.kind === 'elif') {
                    const markerRaw = branch.markerRaw ?? '';
                    const conditionText = readDelimiterPayload(ctx, markerRaw, ELSEIF_MARKER);
                    if (conditionText === null) continue;
                    if (testCondition(ctx, conditionText)) {
                        return shapeBranch(ctx, flags, resolve(branch.body));
                    }
                } else if (branch.kind === 'else') {
                    return shapeBranch(ctx, flags, resolve(branch.body));
                }
            }

            return '';
        },
    });

    MacroRegistry.registerMacro('elseif', {
        aliases: [{ alias: 'elif', visible: true }],
        category: MacroCategory.UTILITY,
        description: 'Else-if branch marker for {{if}} blocks. Usage: {{if a}}...{{elseif b}}...{{else}}...{{/if}}. The condition is evaluated only if earlier branches were falsy.',
        unnamedArgs: [
            {
                name: 'condition',
                description: 'Condition for this branch (same rules as {{if}}).',
                optional: true,
            },
        ],
        delayArgResolution: true,
        exampleUsage: ['{{if .a}}A{{elseif .b}}B{{else}}C{{/if}}'],
        returns: 'Invisible marker carrying the branch condition (consumed by the enclosing {{if}}).',
        handler: ({ unnamedArgs: [condition] }) => withMarkerPayload(ELSEIF_MARKER, condition ?? ''),
    });

    MacroRegistry.registerMacro('unless', {
        category: MacroCategory.UTILITY,
        description: 'Inverse conditional block. Renders the content when the condition is FALSY. Supports a single {{else}} branch. Usage: {{unless condition}}...{{else}}...{{/unless}}.',
        unnamedArgs: [
            {
                name: 'condition',
                description: 'Condition that must be falsy to render the main content.',
            },
            {
                name: 'content',
                description: 'Content to render when the condition is falsy (usually provided as scoped content).',
                optional: true,
            },
        ],
        displayOverride: '{{unless cond}}then{{else}}other{{/unless}}',
        exampleUsage: ['{{unless .flag}}not set{{/unless}}', '{{unless {{hasvar::x}}}}x is missing{{/unless}}'],
        returns: 'Main branch when the condition is falsy, else branch otherwise.',
        delayArgResolution: true,
        handler: (ctx) => {
            const { unnamedArgs, flags, resolve } = ctx;
            const rawCondition = unnamedArgs[0] ?? '';
            const rawBody = unnamedArgs[1] ?? '';
            const branches = splitBranches(rawBody, new Set(['else']));
            const main = branches.find(b => b.kind === 'first');
            const fallback = branches.find(b => b.kind === 'else');
            const truthy = testCondition(ctx, rawCondition);
            if (!truthy) {
                return shapeBranch(ctx, flags, resolve(main?.body ?? ''));
            }
            return fallback ? shapeBranch(ctx, flags, resolve(fallback.body)) : '';
        },
    });

    MacroRegistry.registerMacro('switch', {
        acceptsScoped: true,
        category: MacroCategory.UTILITY,
        list: true,
        description: 'Multi-branch dispatch on an exact value. Block form: {{switch::value}}{{case::a}}...{{case::b}}...{{default}}...{{/switch}}. Inline form: {{switch::value::a::resultA::b::resultB::default}} (odd trailing argument is the default). Only the matching branch is evaluated.',
        unnamedArgs: [
            {
                name: 'value',
                description: 'Value to compare case labels against.',
                optional: true,
            },
        ],
        displayOverride: '{{switch::value}}{{case::a}}A{{default}}other{{/switch}}',
        exampleUsage: [
            '{{switch::{{.mood}}}}{{case::happy}}smiling{{case::angry}}frowning{{default}}neutral{{/switch}}',
            '{{switch::{{.mode}}::on::Enabled::off::Disabled}}',
        ],
        returns: 'The first matching case body, the default body, or an empty string.',
        delayArgResolution: true,
        handler: (ctx) => {
            const { unnamedArgs, list, isScoped, flags, resolve, warn } = ctx;

            const value = resolveTerm(ctx, unnamedArgs[0] ?? '');
            /** @type {string[]} */
            const rest = Array.isArray(list) ? list : [];

            if (isScoped) {
                const body = rest.length > 0 ? rest[rest.length - 1] : '';
                const branches = splitBranches(body, SWITCH_DELIMITERS);
                // Ignore anything before the first case/default marker.
                for (const branch of branches) {
                    if (branch.kind === 'case') {
                        const markerRaw = branch.markerRaw ?? '';
                        const label = readDelimiterPayload(ctx, markerRaw, CASE_MARKER);
                        if (label === null) continue;
                        if (resolveTerm(ctx, label) === value) {
                            return shapeBranch(ctx, flags, resolve(branch.body));
                        }
                    }
                }
                for (const branch of branches) {
                    if (branch.kind === 'default' || branch.kind === 'else') {
                        return shapeBranch(ctx, flags, resolve(branch.body));
                    }
                }
                return '';
            }

            // Inline form: value, label, result, label, result, [default]
            if (rest.length === 0) {
                warn('{{switch}} needs cases: {{switch::value}}{{case::a}}...{{default}}...{{/switch}}');
                return '';
            }

            /** @type {{ label: string, result: string }[]} */
            const cases = [];
            let fallback = undefined;
            for (let i = 0; i + 1 < rest.length; i += 2) {
                const label = resolveTerm(ctx, rest[i] ?? '');
                const result = rest[i + 1] ?? '';
                cases.push({ label, result });
            }
            if (rest.length % 2 === 1) {
                fallback = rest[rest.length - 1];
            }

            for (const entry of cases) {
                if (entry.label.trim() === value) {
                    return shapeBranch(ctx, flags, resolve(entry.result));
                }
            }
            return typeof fallback === 'string' ? shapeBranch(ctx, flags, resolve(fallback)) : '';
        },
    });

    MacroRegistry.registerMacro('case', {
        category: MacroCategory.UTILITY,
        description: 'Case label for {{switch}} blocks. Usage: {{switch::value}}{{case::a}}...{{default}}...{{/switch}}.',
        unnamedArgs: [
            {
                name: 'value',
                description: 'Value this branch matches.',
                optional: true,
            },
        ],
        delayArgResolution: true,
        exampleUsage: ['{{switch::{{.mood}}}}{{case::happy}}smiling{{default}}neutral{{/switch}}'],
        returns: 'Invisible marker carrying the case label (consumed by the enclosing {{switch}}).',
        handler: ({ unnamedArgs: [value] }) => withMarkerPayload(CASE_MARKER, value ?? ''),
    });

    MacroRegistry.registerMacro('default', {
        category: MacroCategory.UTILITY,
        description: 'Default branch marker for {{switch}} blocks. Renders when no {{case}} matches.',
        exampleUsage: ['{{switch::{{.mood}}}}{{case::happy}}smiling{{default}}neutral{{/switch}}'],
        returns: 'Invisible marker (consumed by the enclosing {{switch}}).',
        handler: () => DEFAULT_MARKER,
    });

    // Keep the legacy {{else}} marker registered here as well in case core
    // macros are loaded without this module (import order safety).
    if (!MacroRegistry.hasMacro('else')) {
        MacroRegistry.registerMacro('else', {
            category: MacroCategory.UTILITY,
            description: 'Marks the else branch inside a scoped {{if}} / {{unless}} / {{switch}} block.',
            exampleUsage: ['{{if condition}}true branch{{else}}false branch{{/if}}'],
            returns: 'Invisible marker (consumed by the enclosing block).',
            handler: () => ELSE_MARKER,
        });
    }
}
