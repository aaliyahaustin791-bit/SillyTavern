/**
 * State helpers: {{let}} (temporary bindings), {{rcounter}} (render-scoped
 * counter), {{counter}} and {{toggle}}.
 *
 * {{let}} is the scoped-binding macro: it writes each name/value pair into the
 * LOCAL variable store for the duration of its body and puts the previous
 * values back afterwards (snapshot/restore shared with the iteration family via
 * engine/MacroVarStore.js). Because it writes real local variables, `{{.x}}`,
 * `{{getvar::x}}` and nested loops/macros all see the binding with no new
 * resolution path — and because it restores, it can shadow a variable the
 * caller owns and even nest inside itself.
 *
 * {{rcounter}} is the other kind of counter: it is *not* a variable. Its values
 * live in a module-level map that is never written to chat variables or chat
 * metadata, and is cleared whenever a generation starts or the chat changes.
 * That makes it safe for prompt-time numbering (scene 1, scene 2 …) where the
 * persisted count would drift across re-rolls.
 */

import { MacroRegistry, MacroCategory } from '../engine/MacroRegistry.js';
import { getVariableStores, snapshotVars, restoreVars } from '../engine/MacroVarStore.js';
import { eventSource, event_types } from '../../events.js';

/** Render-scoped counters. Deliberately not persisted anywhere. */
const renderCounters = new Map();

export function resetRenderCounters() {
    renderCounters.clear();
}

// A new generation (or a different chat) starts the render counter at 0 again.
// Guarded: the events module is stubbed in the Node harness and may not emit.
try {
    eventSource.on(event_types.GENERATION_STARTED, resetRenderCounters);
    eventSource.on(event_types.CHAT_CHANGED, resetRenderCounters);
} catch {
    // No event bus available (harness) — counters live for the process instead.
}

/** Registers the state helper family. */
export function registerScopeMacros() {
    MacroRegistry.registerMacro('let', {
        category: MacroCategory.VARIABLE,
        unnamedArgs: [],
        list: true,
        acceptsScoped: true,
        delayArgResolution: true,
        description: 'Bind local variables for the duration of a scoped body, then restore whatever was there before. Usage: {{let::name::value::other::value}}...{{/let}}. Shadowing and nesting are safe; {{.name}} and {{getvar::name}} both see the binding inside the body.',
        returns: 'The body, resolved with the temporary bindings in place.',
        exampleUsage: [
            '{{let::mood::tense::weather::rain}}{{.mood}} {{.weather}}{{/let}}',
            '{{let::count::{{count::a,b,c}}}}{{calc::{{.count}} * 2}}{{/let}}',
        ],
        aliases: [
            { alias: 'withVar', visible: false },
            { alias: 'scope', visible: false },
        ],
        handler: ctx => {
            const { isScoped, resolve, warn, flags } = ctx;
            if (!isScoped) {
                warn('{{let}} needs a body: {{let::name::value}}...{{/let}}');
                return '';
            }

            const parts = Array.isArray(ctx.list) ? [...ctx.list] : [];
            const rawBody = parts.pop() ?? '';

            const store = getVariableStores().local;
            if (!store) return '';

            if (parts.length % 2 !== 0) {
                warn('{{let}} takes name/value pairs — the last name has no value and is ignored');
            }

            /** @type {[string, string][]} */
            const bindings = [];
            for (let i = 0; i + 1 < parts.length; i += 2) {
                const key = String(resolve(String(parts[i] ?? '')) ?? '').trim();
                if (key === '') continue;
                let value = String(resolve(String(parts[i + 1] ?? '')) ?? '');
                if (!flags?.preserveWhitespace) value = value.trim();
                bindings.push([key, value]);
            }

            const body = () => {
                const resolved = String(resolve(rawBody) ?? '');
                return flags?.preserveWhitespace ? resolved : ctx.trimContent(resolved);
            };

            if (bindings.length === 0) return body();

            const saved = snapshotVars(store, bindings.map(([key]) => key));
            try {
                for (const [key, value] of bindings) store.set(key, value);
                return body();
            } finally {
                restoreVars(store, saved);
            }
        },
    });

    MacroRegistry.registerMacro('rcounter', {
        category: MacroCategory.UTILITY,
        unnamedArgs: [
            { name: 'name', description: 'Counter name.' },
            { name: 'reset', description: 'Pass "reset" to zero the counter.', optional: true },
        ],
        description: 'Increment a render-scoped counter and return the new value. The counter is never written to chat variables or metadata — it resets at every generation and on chat change, so re-rolls and prompt rebuilds start from 0 again. Pass "reset" as the second argument to zero it explicitly.',
        returns: 'The new counter value (or 0 after a reset).',
        returnType: 'integer',
        exampleUsage: ['{{rcounter::scene}}', '{{rcounter::scene::reset}}'],
        handler: ({ unnamedArgs }) => {
            const key = String(unnamedArgs[0] ?? '').trim();
            if (key === '') return '0';
            if (String(unnamedArgs[1] ?? '').trim().toLowerCase() === 'reset') {
                renderCounters.set(key, 0);
                return '0';
            }
            const next = (renderCounters.get(key) ?? 0) + 1;
            renderCounters.set(key, next);
            return String(next);
        },
    });

    MacroRegistry.registerMacro('counter', {
        category: MacroCategory.VARIABLE,
        unnamedArgs: [{ name: 'name', description: 'Counter name (a local variable).' }],
        description: 'Increment a chat-persisted local counter and return the new value. Same effect as {{incvar}} — provided under the name the other macro sets use.',
        returns: 'The new value of the counter.',
        returnType: 'integer',
        exampleUsage: ['{{counter::visits}}'],
        handler: ({ unnamedArgs, normalize }) => {
            const key = String(unnamedArgs[0] ?? '').trim();
            if (key === '') return '0';
            const store = getVariableStores().local;
            if (!store) return '0';
            return normalize(store.inc(key));
        },
    });

    MacroRegistry.registerMacro('toggle', {
        category: MacroCategory.VARIABLE,
        unnamedArgs: [{ name: 'name', description: 'Local variable to flip.' }],
        description: 'Flip a chat-persisted boolean local variable and return the new value ("true" when it was not true, else "false"). Handy for alternating branches across messages.',
        returns: '"true" or "false".',
        returnType: 'boolean',
        exampleUsage: ['{{if {{toggle::mood_flip}}}}...{{else}}...{{/if}}'],
        handler: ({ unnamedArgs }) => {
            const key = String(unnamedArgs[0] ?? '').trim();
            if (key === '') return 'false';
            const store = getVariableStores().local;
            if (!store) return 'false';
            const current = String(store.get(key) ?? '');
            const next = current === 'true' ? 'false' : 'true';
            store.set(key, next);
            return next;
        },
    });
}
