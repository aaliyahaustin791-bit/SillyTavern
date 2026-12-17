// Reroll Nudge — makes re-rolls produce a genuinely different take.
//
// The problem it solves: on a long, heavily-tracked chat the preset's state
// blocks (resolved / unresolved / toward next / pending) already name the next
// beat, so regenerate at temp 1 replays the same scene with ~90% identical
// sentences. Sampling is not the bottleneck — the prompt is pinned.
//
// The mechanism is deliberately small and additive:
//   GENERATION_STARTED(regenerate|swipe) → snapshot the previous take's opening
//   CHAT_COMPLETION_PROMPT_READY         → append ONE hidden system message to
//                                          the end of the prompt
//   GENERATION_STARTED(anything else)    → disarm, so normal generations and
//                                          background 'quiet' calls never see it
//
// The injected message is added after ST's token counting, so it sits about
// 120 tokens over the budget (and does not appear in the Prompt Inspector,
// which renders the collection before the prompt-ready event fires).

import { extension_settings } from '../../extensions.js';
import { eventSource, event_types, saveSettingsDebounced } from '../../../script.js';
import { DEFAULT_TEMPLATE, createRerollNudge, migrateSettings } from './nudge-core.js';

const extensionName = 'fork-reroll-nudge';

// NOTE: per-key defaults + template migration live in migrateSettings()
// (nudge-core.js) so they are unit-tested. A whole-object guard has silently
// dropped newly added keys in this fork before.
function settings() {
    if (!extension_settings[extensionName] || typeof extension_settings[extensionName] !== 'object') {
        extension_settings[extensionName] = {};
    }
    return migrateSettings(extension_settings[extensionName]);
}

const nudge = createRerollNudge({
    getChat: () => SillyTavern.getContext().chat,
    getSettings: settings,
});

let announced = false;

function wireEvents() {
    eventSource.on(event_types.GENERATION_STARTED, (type, _params, dryRun) => {
        try {
            nudge.generationStarted(type, dryRun === true);
        } catch (error) {
            console.warn('[Reroll Nudge] generation start failed:', error);
        }
    });

    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, eventData => {
        try {
            if (!eventData || eventData.dryRun) return;
            const injected = nudge.promptReady(eventData.chat);
            if (!injected) return;
            console.log('[Reroll Nudge] alternative-take directive appended to the prompt.');
            if (!announced) {
                announced = true;
                if (typeof toastr !== 'undefined') {
                    toastr.info('This take is steered away from the previous one.', 'Reroll Nudge', { timeOut: 4000 });
                }
            }
        } catch (error) {
            console.warn('[Reroll Nudge] prompt injection failed:', error);
        }
    });
}

// ── Settings UI ────────────────────────────────────────────────────────────
// Injected into ST's Extensions drawer (#extensions_settings), the proven fork
// pattern. ST re-renders that container, so a debounced observer re-injects.

function buildPanel() {
    const panel = document.createElement('div');
    panel.id = 'frn-settings';
    panel.className = 'frn-settings';
    panel.innerHTML = `
        <div class="frn-title">Reroll Nudge</div>
        <label class="frn-row frn-check">
            <input type="checkbox" id="frn-enabled">
            <span>Steer re-rolls to a different take</span>
        </label>
        <label class="frn-row frn-check">
            <input type="checkbox" id="frn-trim">
            <span>Trim the rejected take that ReSwipe quotes</span>
        </label>
        <div class="frn-hint">
            Only on regenerate / new swipe. One hidden instruction is appended to the end of the
            prompt, quoting the previous take's opening and asking for a different option from the
            ones already in the story state. When NemoPresetExt's ReSwipe wrapper is present it
            also supplies the missing rejection reason — and, with the box above ticked, cuts the
            quoted copy of the rejected take (~23k chars in a tracked chat) down to its first and
            last few hundred characters, leaving the instruction and code fence intact. Normal
            generations are untouched.
        </div>
        <label class="frn-row frn-col">
            <span>Opening excerpt (characters)</span>
            <input type="number" id="frn-opening-chars" min="60" max="600" step="20">
        </label>
        <label class="frn-row frn-col">
            <span>Instruction template — <code>{take}</code> = take number, <code>{opening}</code> = excerpt
                (lines containing <code>{opening}</code> are dropped when there is no previous take)</span>
            <textarea id="frn-template" rows="7" spellcheck="false"></textarea>
        </label>`;
    return panel;
}

function bindPanel(panel) {
    const s = settings();

    const enabled = panel.querySelector('#frn-enabled');
    enabled.checked = s.enabled !== false;
    enabled.addEventListener('change', () => {
        s.enabled = enabled.checked;
        saveSettingsDebounced();
    });

    const trim = panel.querySelector('#frn-trim');
    trim.checked = s.trimRejected !== false;
    trim.addEventListener('change', () => {
        s.trimRejected = trim.checked;
        saveSettingsDebounced();
    });

    const chars = panel.querySelector('#frn-opening-chars');
    chars.value = String(s.openingChars);
    chars.addEventListener('change', () => {
        const value = Number.parseInt(chars.value, 10);
        s.openingChars = Number.isFinite(value) ? Math.min(600, Math.max(60, value)) : 220;
        chars.value = String(s.openingChars);
        saveSettingsDebounced();
    });

    const template = panel.querySelector('#frn-template');
    template.value = s.template ?? DEFAULT_TEMPLATE;
    template.addEventListener('input', () => {
        s.template = template.value;
        saveSettingsDebounced();
    });

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'frn-reset';
    reset.textContent = 'Reset template';
    reset.addEventListener('click', () => {
        s.template = DEFAULT_TEMPLATE;
        template.value = DEFAULT_TEMPLATE;
        saveSettingsDebounced();
    });
    panel.appendChild(reset);
}

function injectPanel() {
    const holder = document.getElementById('extensions_settings') || document.getElementById('extensions_settings2');
    if (!holder || document.getElementById('frn-settings')) return;
    const panel = buildPanel();
    holder.appendChild(panel);
    bindPanel(panel);
}

function observeDrawer() {
    let timer = null;
    const observer = new MutationObserver(() => {
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            injectPanel();
        }, 150);
    });
    observer.observe(document.body, { childList: true, subtree: true });
}

let booted = false;

function boot() {
    if (booted) return;
    booted = true;
    try {
        settings();
        wireEvents();
        injectPanel();
        observeDrawer();
        console.log('[Reroll Nudge] loaded');
    } catch (error) {
        console.error('[Reroll Nudge] init failed:', error);
    }
}

export function init() {
    boot();
}

jQuery(() => boot());

export { nudge };
