// Fork Music — native music player for the SillyTavern mobile+agents fork.
//
// Marinara Engine parity for its Music DJ player, built natively on ST's
// extension API rather than ported from React:
//   - Sources: Local library (this file, shipped), YouTube + Spotify staged.
//   - Dual <audio> engine with equal-power crossfade through a Web Audio
//     gain graph (same idea as Marinara's game-audio.ts).
//   - Mobile: draggable floating widget. Top-anchored with vh units because
//     this device refuses bottom-anchoring inside transformed containing
//     blocks (see the fork's containing-block notes).
//   - AI-aware: injects the library mood vocabulary + now-playing into the
//     prompt so the model can call tracks, and accepts an inline
//     [music: ...] / [stop music] directive in replies.
//
// Server side lives in src/endpoints/fork-music.js (library scan, upload,
// range-aware file streaming).

import { extension_settings, getContext } from '../../extensions.js';
import { eventSource, event_types, saveSettingsDebounced } from '../../../script.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../slash-commands/SlashCommandArgument.js';
import { getRequestHeaders } from '../../../script.js';

const extensionName = 'fork-music';
const extensionFolderPath = `scripts/extensions/${extensionName}`;

const MUSIC_API = '/api/fork-music';

// ── Settings ────────────────────────────────────────────────────────────────
// NOTE: always merge per key at boot. A whole-object `if (!hasOwn)` guard
// silently disables new settings on existing installs (fork lesson).
const defaultSettings = {
    enabled: true,
    source: 'local',          // 'local' | 'youtube' | 'spotify'
    volume: 70,               // 0-100
    muted: false,
    fadeMs: 1600,             // crossfade duration
    loop: true,               // loop the current track when nothing follows
    shuffle: false,
    autoPlayOnPick: true,     // start playing as soon as the AI picks a track
    injectPrompt: true,       // tell the model what music is available/playing
    promptDepth: 4,
    showWidget: true,
    widgetTop: 132,           // px from viewport top (vh-anchored)
    widgetRight: 10,
    lastMood: 'any',
    youtubeApiKey: '',
    spotifyClientId: '',
    spotifyToken: null,       // { access_token, refresh_token, expires_at }
    spotifyDeviceId: '',      // play through a real device instead of the in-tab SDK
    spotifyDeviceName: '',
};

function settings() {
    if (!extension_settings[extensionName]) {
        extension_settings[extensionName] = {};
    }
    return extension_settings[extensionName];
}

function ensureSettings() {
    const merged = Object.assign({}, defaultSettings, extension_settings[extensionName] || {});
    extension_settings[extensionName] = merged;
    return merged;
}

const S = {
    library: [],
    moods: [],
    queue: [],
    queueIndex: -1,
    playing: false,
    paused: false,
    current: null,          // { id, path, title, mood, source }
    ytPlayer: null,
    ytReady: false,
    dragging: false,
    toastTimer: null,
    ytPlaybackWanted: false,
};

// ── Audio engine ────────────────────────────────────────────────────────────
// Two elements (A/B) plus a Web Audio gain per element so we can crossfade
// instead of hard-cutting between tracks.
const Engine = {
    ctx: null,
    els: [],
    gains: [],
    active: 0,
    unlocked: false,

    init() {
        if (this.els.length) return;
        for (let i = 0; i < 2; i++) {
            const el = document.createElement('audio');
            el.preload = 'auto';
            el.crossOrigin = 'anonymous';
            el.addEventListener('ended', () => onTrackEnded(el));
            el.addEventListener('error', () => {
                if (el === this.current()) {
                    toastMsg('Could not play that track');
                    setPlayingUI(false);
                }
            });
            // Ambient session = never duck/hijack other audio on Android.
            this.els.push(el);
        }
        this.attachUnlock();
        this.applyVolume();
    },

    // Web Audio needs a user gesture before it will make sound.
    attachUnlock() {
        const unlock = () => {
            this.unlocked = true;
            this.ensureCtx();
            const ctx = this.ctx;
            if (ctx && ctx.state === 'suspended') ctx.resume();
            document.removeEventListener('pointerdown', unlock, true);
            document.removeEventListener('keydown', unlock, true);
            document.removeEventListener('touchstart', unlock, true);
        };
        document.addEventListener('pointerdown', unlock, true);
        document.addEventListener('keydown', unlock, true);
        document.addEventListener('touchstart', unlock, true);
    },

    ensureCtx() {
        if (this.ctx) return this.ctx;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        try {
            this.ctx = new Ctx();
            try {
                if (navigator.audioSession) navigator.audioSession.type = 'ambient';
            } catch { /* platform-specific */ }
            this.gains = this.els.map((el) => {
                const gain = this.ctx.createGain();
                gain.gain.value = 0;
                const source = this.ctx.createMediaElementSource(el);
                source.connect(gain).connect(this.ctx.destination);
                return gain;
            });
        } catch (error) {
            console.warn('[fork-music] Web Audio unavailable, falling back to plain volume', error);
            this.ctx = null;
        }
        this.applyVolume();
        return this.ctx;
    },

    current() {
        return this.els[this.active] || null;
    },

    other() {
        return this.els[1 - this.active] || null;
    },

    gainFor(el) {
        const index = this.els.indexOf(el);
        return index === -1 ? null : this.gains[index];
    },

    maxGain() {
        return settings().muted ? 0 : Math.max(0, Math.min(1, settings().volume / 100));
    },

    applyVolume() {
        const target = this.maxGain();
        this.els.forEach((el) => {
            el.volume = 1; // audio-level volume stays at unity; gain node does the work
            const gain = this.gainFor(el);
            if (gain && !this.fading) gain.gain.value = (el === this.current() && !el.paused) ? target : 0;
        });
        if (!this.ctx) {
            // No Web Audio (older WebView): fall back to element volume.
            this.els.forEach((el) => { el.volume = target; });
        }
    },

    fade(el, to, ms = settings().fadeMs) {
        const gain = this.gainFor(el);
        if (!gain || !this.ctx) {
            el.volume = Math.max(0, Math.min(1, to));
            return Promise.resolve();
        }
        const now = this.ctx.currentTime;
        const from = gain.gain.value;
        this.fading = true;
        try {
            gain.gain.cancelScheduledValues(now);
            gain.gain.setValueAtTime(from, now);
            gain.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, to)), now + Math.max(0.05, ms / 1000));
        } catch {
            gain.gain.value = to;
        }
        return new Promise((resolve) => setTimeout(() => { this.fading = false; resolve(); }, Math.max(60, ms) + 40));
    },

    /**
     * Crossfade from the current track to a new URL.
     * @param {string} url
     * @param {boolean} loop
     */
    async play(url, loop = false) {
        this.init();
        this.ensureCtx();
        if (this.ctx && this.ctx.state === 'suspended') {
            try { await this.ctx.resume(); } catch { /* needs gesture */ }
        }

        const incoming = this.other();
        const outgoing = this.current();
        const target = this.maxGain();

        // ⚠️ volume 0 + not muted = playback that looks healthy (the element
        // really is playing, the UI says "playing") but makes no sound at all.
        // Say so loudly so a console screenshot identifies it immediately.
        if (target === 0 && !settings().muted) {
            console.warn('[fork-music] playing at volume 0 — silent by design. '
                + 'Drag the volume slider up (or /music volume 70).');
        }

        incoming.loop = !!loop;
        incoming.src = url;
        incoming.currentTime = 0;
        try {
            incoming.load();
            await incoming.play();
        } catch (error) {
            console.warn('[fork-music] play() rejected', error);
            throw error;
        }

        this.active = 1 - this.active;
        // Ramp the incoming in and the outgoing out at the same time.
        this.fade(incoming, target);
        if (outgoing && !outgoing.paused) {
            this.fade(outgoing, 0);
            setTimeout(() => {
                if (outgoing !== this.current()) {
                    outgoing.pause();
                    outgoing.removeAttribute('src');
                    try { outgoing.load(); } catch { /* noop */ }
                }
            }, Math.max(120, settings().fadeMs) + 80);
        } else if (outgoing) {
            outgoing.pause();
        }
        return true;
    },

    pause() {
        const el = this.current();
        if (!el) return;
        const gain = this.gainFor(el);
        if (gain && this.ctx) {
            gain.gain.value = 0;
        }
        el.pause();
    },

    async resume() {
        const el = this.current();
        if (!el || !el.src) return;
        this.ensureCtx();
        if (this.ctx && this.ctx.state === 'suspended') {
            try { await this.ctx.resume(); } catch { /* noop */ }
        }
        await el.play();
        this.fade(el, this.maxGain(), 220);
    },

    async stop(ms = 400) {
        const el = this.current();
        if (!el) return;
        await this.fade(el, 0, ms);
        el.pause();
        el.removeAttribute('src');
        try { el.load(); } catch { /* noop */ }
    },

    setVolume() {
        const gain = this.gainFor(this.current());
        if (gain && this.ctx && !this.fading) {
            gain.gain.value = this.maxGain();
        } else if (!this.ctx) {
            this.applyVolume();
        }
        if (settings().source === 'spotify' && spotifyModule && typeof spotifyModule.setVolume === 'function') {
            void spotifyModule.setVolume(settings().volume).catch(() => { });
        }
    },

    /** Actual volume percent, used by callers that need the number. */
    volumePercent() {
        return settings().volume;
    },
};

// ── Library ─────────────────────────────────────────────────────────────────
function headers(extra = {}) {
    return Object.assign({}, getRequestHeaders(), extra);
}

async function loadLibrary() {
    try {
        const response = await fetch(`${MUSIC_API}/library`, { method: 'GET', headers: headers() });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        S.library = Array.isArray(data.tracks) ? data.tracks : [];
        S.moods = Array.isArray(data.moods) ? data.moods : [];
        renderAllPanels();
        renderMoodChips();
        return S.library;
    } catch (error) {
        console.error('[fork-music] library load failed', error);
        toastMsg('Music library could not be loaded');
        S.library = [];
        renderAllPanels();
        return [];
    }
}

function trackUrl(track) {
    return `${MUSIC_API}/file/${track.path.split('/').map(encodeURIComponent).join('/')}`;
}

function filteredTracks() {
    const mood = settings().lastMood;
    const pool = (!mood || mood === 'any') ? S.library.slice() : S.library.filter(t => t.mood === mood);
    if (settings().shuffle) {
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pool[i], pool[j]] = [pool[j], pool[i]];
        }
    }
    return pool;
}

// ── Playback orchestration ──────────────────────────────────────────────────
async function playTrack(track, { announce = true } = {}) {
    if (!track) return false;
    const source = settings().source;
    if (source === 'youtube') return playYouTubeTrack(track);
    if (source === 'spotify') return playSpotifyTrack(track);

    // Only one surface may make sound — kill YouTube before local playback.
    stopYouTube();
    // Seed the queue when playback started from OUTSIDE the transport controls
    // (a [music:] directive, the DJ card, a mood chip). Those called playTrack
    // directly, so S.queue stayed empty and onTrackEnded had nothing to advance
    // to — the AI's pick played once and playback just stopped.
    if (!S.queue.includes(track)) {
        let pool = filteredTracks();
        let index = pool.indexOf(track);
        if (index < 0) {
            // The track's mood may not be the active filter; fall back to its own pool.
            pool = S.library.filter(t => t.mood === track.mood);
            index = pool.indexOf(track);
        }
        if (index >= 0) {
            S.queue = pool;
            S.queueIndex = index;
        }
    }
    S.current = Object.assign({}, track, { source: 'local' });
    try {
        await Engine.play(trackUrl(track), !!settings().loop);
        setPlayingUI(true);
        renderNowPlaying();
        pushMusicPrompt();
        if (announce) toastMsg(`♪ ${track.title}`);
        return true;
    } catch (error) {
        console.error('[fork-music] play failed', error);
        toastMsg('Tap the screen once, then press play (browser blocked autoplay)');
        setPlayingUI(false);
        return false;
    }
}

function onTrackEnded(el) {
    if (el !== Engine.current()) return;
    if (S.queue.length && S.queueIndex >= 0 && S.queueIndex < S.queue.length - 1) {
        S.queueIndex += 1;
        void playTrack(S.queue[S.queueIndex], { announce: false });
        return;
    }
    setPlayingUI(false);
}

/**
 * Turn a mood tag into something a music search will actually find. Used only
 * for the remote sources — the local library matches on filenames instead.
 */
const MOOD_QUERIES = {
    combat: 'epic battle music instrumental',
    battle: 'epic battle music instrumental',
    tense: 'tense suspense music instrumental',
    horror: 'horror ambient music',
    dread: 'dark ominous ambient music',
    exploration: 'adventure exploration music orchestral',
    travel: 'journey music instrumental',
    travel_rest: 'calm travel music',
    rest: 'quiet restful music',
    calm: 'calm ambient music',
    peaceful: 'peaceful piano music',
    town: 'peaceful town music',
    tavern: 'medieval tavern music',
    romance: 'romantic instrumental music',
    love: 'tender romantic piano',
    melancholy: 'melancholy piano instrumental',
    sad: 'sad emotional instrumental music',
    grief: 'mourning requiem music',
    triumph: 'triumphant orchestral music',
    urgency: 'fast paced action music',
    chase: 'high energy chase music',
    comedy: 'playful quirky music',
    fluff: 'cute lighthearted music',
    slice_of_life: 'lofi chill music',
    'slice of life': 'lofi chill music',
    general: 'background music instrumental',
    any: 'background music instrumental',
};

function moodQuery(mood) {
    const key = String(mood || '').trim().toLowerCase();
    return MOOD_QUERIES[key] || `${key} music instrumental`.trim();
}

/** The query the remote sources should search for right now. */
function remoteQuery({ vary = false } = {}) {
    const mood = settings().lastMood || 'any';
    const base = moodQuery(mood);
    if (!vary) return base;
    const variants = ['instrumental', 'ambient', 'orchestral', 'lofi', 'cinematic', 'piano'];
    const pick = variants[Math.floor(Math.random() * variants.length)];
    return `${base} ${pick}`.trim();
}

function nextTrack() {
    if (settings().source === 'spotify') {
        const reason = spotifyBlockedReason();
        if (reason) { guideSpotifySetup(reason); return; }
        void playSpotifySearch();
        return;
    }
    if (settings().source === 'youtube') {
        void playYouTubeForMood();
        return;
    }
    const pool = filteredTracks();
    if (!pool.length) { toastMsg('No tracks in this mood'); return; }
    if (S.queue.length && S.queueIndex < S.queue.length - 1) {
        S.queueIndex += 1;
        return void playTrack(S.queue[S.queueIndex], { announce: false });
    }
    const currentId = S.current && S.current.id;
    let index = pool.findIndex(t => t.id === currentId);
    index = index === -1 ? 0 : (index + 1) % pool.length;
    S.queue = pool;
    S.queueIndex = index;
    return void playTrack(pool[index], { announce: false });
}

function prevTrack() {
    if (settings().source === 'spotify') {
        const reason = spotifyBlockedReason();
        if (reason) { guideSpotifySetup(reason); return; }
        // ⏮ steps back through the fork's OWN history; with none, pick a fresh track.
        void loadSpotify()
            .then(async (module) => {
                if (await module.replayPrevious()) return true;
                return playSpotifySearch();
            })
            .catch((error) => toastMsg(`Spotify: ${error.message}`));
        return;
    }
    if (settings().source === 'youtube') {
        void playYouTubeForMood();
        return;
    }
    const pool = filteredTracks();
    if (!pool.length) { toastMsg('No tracks in this mood'); return; }
    if (S.queue.length && S.queueIndex > 0) {
        S.queueIndex -= 1;
        return void playTrack(S.queue[S.queueIndex], { announce: false });
    }
    const currentId = S.current && S.current.id;
    let index = pool.findIndex(t => t.id === currentId);
    index = index <= 0 ? pool.length - 1 : index - 1;
    S.queue = pool;
    S.queueIndex = index;
    return void playTrack(pool[index], { announce: false });
}

/**
 * Play the first library track whose title/mood matches a free-text request.
 * Used by [music: ...] directives and the /music command.
 */
function findByText(text) {
    const needle = String(text || '').trim().toLowerCase();
    if (!needle) return null;
    const pool = S.library;
    if (!pool.length) return null;

    const exact = pool.find(t => t.title.toLowerCase() === needle);
    if (exact) return exact;

    const scored = pool.map((track) => {
        const title = track.title.toLowerCase();
        let score = 0;
        if (title.includes(needle)) score += 60;
        if (needle.includes(title)) score += 50;
        if (track.mood && needle.includes(track.mood)) score += 40;
        const words = needle.split(/[\s,;/]+/).filter(w => w.length > 2);
        for (const word of words) {
            if (title.includes(word)) score += 12;
            if (track.mood.includes(word)) score += 8;
        }
        return { track, score };
    }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);

    if (scored.length) return scored[0].track;

    // Nothing matched by name — fall back to the mood pool so music still plays.
    const moodPool = filteredTracks();
    return moodPool.length ? moodPool[Math.floor(Math.random() * moodPool.length)] : null;
}

// ── AI integration ──────────────────────────────────────────────────────────
const MUSIC_DIRECTIVE = /\[(?:music|play|song)\s*:\s*([^\]]+)\]|\[(?:stop|end)\s+music\]/gi;

function parseMusicDirectives(text) {
    if (typeof text !== 'string' || !text) return;
    MUSIC_DIRECTIVE.lastIndex = 0;
    let match;
    const actions = [];
    while ((match = MUSIC_DIRECTIVE.exec(text)) !== null) {
        actions.push({ raw: match[0], query: match[1] });
    }
    if (!actions.length) return;

    for (const action of actions) {
        const isStop = /\[(?:stop|end)\s+music\]/i.test(action.raw);
        if (isStop) {
            void Engine.stop().then(() => setPlayingUI(false));
            continue;
        }
        const track = findByText(action.query);
        if (track && settings().source === 'local') {
            // Don't restart what is already playing — repeated directives (and
            // swipes/regenerations re-parsing the same text) used to reload the
            // current track from zero.
            if (S.current && S.current.id === track.id && S.playing) continue;
            void playTrack(track, { announce: false });
        } else {
            void playForMood(action.query);
        }
    }
}

/** Mood-driven pick — the "Music DJ" behaviour, available on every source. */
async function playForMood(moodText) {
    const query = String(moodText || '').trim();
    if (!query) return false;
    if (settings().source === 'youtube') return searchAndPlayYouTube(query);
    if (settings().source === 'spotify') return playSpotifySearchGuarded(query);
    const track = findByText(query);
    if (!track) {
        toastMsg('No matching track in the library');
        return false;
    }
    return playTrack(track, { announce: true });
}

/** Prompt block so the model knows what it can play and what is playing. */
function musicPromptBlock() {
    if (!settings().enabled || !settings().injectPrompt) return '';
    const moods = S.moods.length ? S.moods.join(', ') : 'general';
    const trackList = S.library.slice(0, 40).map(t => `${t.title} [${t.mood}]`).join(' | ');
    const now = S.current
        ? `${S.current.title}${S.current.mood ? ` (${S.current.mood})` : ''}${S.paused ? ' — paused' : ''}`
        : 'nothing';
    return [
        '[Music player available]',
        `Sources: ${settings().source}.`,
        `Moods: ${moods}.`,
        trackList ? `Tracks: ${trackList}` : 'The library is empty.',
        `Now playing: ${now}.`,
        'To change the music mid-scene, write a directive on its own line: [music: <title or mood>] to play, [stop music] to stop.',
        'Issue a directive whenever the mood of the scene genuinely shifts — a fight breaks out, calm follows the storm, the scene moves somewhere new, the tone turns. Match the NEW mood, not the one already playing.',
        'Only when it actually changes: never re-issue a directive for music that already fits, and never change the track mid-beat for no reason.',
    ].join('\n');
}

function pushMusicPrompt() {
    try {
        const context = getContext();
        if (!context || typeof context.setExtensionPrompt !== 'function') return;
        const block = musicPromptBlock();
        context.setExtensionPrompt(
            'FORK_MUSIC',
            block,
            1, // extension prompt role/position: in-chat at depth
            Math.max(0, Number(settings().promptDepth) || 4),
            false,
        );
    } catch (error) {
        console.warn('[fork-music] prompt injection unavailable', error);
    }
}

// ── Bridge for other extensions (fork-agents Music DJ) ─────────────────────
// Keeps the two extensions decoupled: the DJ agent only ever talks to this
// small surface, so either side can be disabled without breaking the other.
function installBridge() {
        window.__forkMusic = {
            getState() {
            return {
                source: settings().source,
                moods: S.moods.slice(),
                library: S.library.map(t => ({ id: t.id, title: t.title, mood: t.mood })),
                current: S.current ? { title: S.current.title, mood: S.current.mood, source: S.current.source } : null,
                playing: S.playing,
                paused: S.paused,
                volume: settings().volume,
            };
        },
        /** Play by title or mood text. Resolves true when playback started. */
        play(titleOrMood) {
            return playForMood(titleOrMood);
        },
        playTrackById(id) {
            const track = S.library.find(t => t.id === id);
            return track ? playTrack(track, { announce: true }) : Promise.resolve(false);
        },
        stop() {
            stopYouTube();
            if (settings().source === 'spotify') {
                void loadSpotify().then(module => module.stop()).catch(() => { });
                setPlayingUI(false);
                return Promise.resolve(true);
            }
            return Engine.stop().then(() => { setPlayingUI(false); S.paused = true; pushMusicPrompt(); });
        },
        pause() {
            Engine.pause();
            S.paused = true;
            setPlayingUI(false);
            return Promise.resolve(true);
        },
        resume() {
            return Engine.resume().then(() => { S.paused = false; setPlayingUI(true); });
        },
        next() { nextTrack(); },
        prev() { prevTrack(); },
        setVolume(value) {
            settings().volume = Math.max(0, Math.min(100, Number(value) || 0));
            Engine.setVolume();
            renderControls();
            saveSettingsDebounced();
            return settings().volume;
        },
        setSource(source) { setSource(source); return settings().source; },
            setMood(mood) {
                settings().lastMood = mood || 'any';
                saveSettingsDebounced();
                renderMoodChips();
                return settings().lastMood;
            },
            rescan() { return loadLibrary().then(() => S.library.length); },
    };
}

/** Resolves true once the player is booted — the DJ agent awaits this. */
/**
 * The Spotify module calls back into these helpers (settings access, toasts,
 * UI updates) to stay decoupled from this file's internals.
 */
function installDeps() {
    window.__forkMusicDeps = {
        settings,
        save: saveSettingsDebounced,
        headers,
        toast: toastMsg,
        setPlaying: (playing) => setPlayingUI(playing),
        setProgress: (percent) => {
            const fill = document.getElementById('fm-progress-fill');
            if (fill) fill.style.width = `${Math.max(0, Math.min(100, Number(percent) || 0))}%`;
        },
        setNowPlaying: (info) => {
            S.current = Object.assign({ id: 'spotify', mood: '', source: 'spotify' }, info || {});
            renderNowPlaying();
            renderArt(info && info.art);
            setPlayingUI(true);
        },
        onConnected: () => {
            setSource('spotify');
            void loadSpotify().then((module) => {
                if (module.isConnected()) toastMsg('Spotify connected');
            }).catch(() => { });
        },
    };
}

function installReadySignal() {
    window.__forkMusicReady = new Promise((resolve) => { resolveReady = resolve; });
}
let resolveReady = null;

// ── UI ──────────────────────────────────────────────────────────────────────
function el(tag, attrs = {}, html = '') {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (key === 'class') node.className = value;
        else if (key === 'style') node.setAttribute('style', value);
        else if (key.startsWith('data-')) node.setAttribute(key, value);
        else node.setAttribute(key, value);
    }
    if (html) node.innerHTML = html;
    return node;
}

function toastMsg(text) {
    if (window.toastr && typeof window.toastr.info === 'function') {
        window.toastr.info(String(text), 'Fork Music', { timeOut: 2600, positionClass: 'toast-bottom-center' });
        return;
    }
    console.log('[fork-music]', text);
}

function buildWidget() {
    if (document.getElementById('fm-widget')) return;
    const root = el('div', { id: 'fm-widget', class: 'fm-widget fm-collapsed' });

    root.innerHTML = `
        <div class="fm-head" id="fm-head">
            <div class="fm-art" id="fm-art"><i class="fa-solid fa-music"></i></div>
            <div class="fm-meta">
                <div class="fm-title" id="fm-title">Nothing playing</div>
                <div class="fm-sub" id="fm-sub">Tap to open the player</div>
            </div>
            <button class="fm-icon fm-round" id="fm-collapse" title="Collapse"><i class="fa-solid fa-chevron-down"></i></button>
        </div>
        <div class="fm-body">
            <div class="fm-sourcebar" id="fm-sourcebar">
                <button class="fm-src is-active" data-src="local"><i class="fa-solid fa-folder-open"></i> Local</button>
                <button class="fm-src" data-src="youtube"><i class="fa-brands fa-youtube"></i> YouTube</button>
                <button class="fm-src" data-src="spotify"><i class="fa-brands fa-spotify"></i> Spotify</button>
            </div>
            <div class="fm-moods" id="fm-moods"></div>
            <div class="fm-progress" id="fm-progress"><div class="fm-progress-fill" id="fm-progress-fill"></div></div>
            <div class="fm-controls">
                <button class="fm-icon" id="fm-prev" title="Previous"><i class="fa-solid fa-backward-step"></i></button>
                <button class="fm-icon fm-play" id="fm-toggle" title="Play/pause"><i class="fa-solid fa-play"></i></button>
                <button class="fm-icon" id="fm-next" title="Next"><i class="fa-solid fa-forward-step"></i></button>
                <button class="fm-icon" id="fm-shuffle" title="Shuffle"><i class="fa-solid fa-shuffle"></i></button>
                <button class="fm-icon" id="fm-loop" title="Loop"><i class="fa-solid fa-repeat"></i></button>
                <button class="fm-icon" id="fm-open-settings" title="Music settings"><i class="fa-solid fa-gear"></i></button>
            </div>
            <div class="fm-volrow">
                <button class="fm-icon" id="fm-mute" title="Mute"><i class="fa-solid fa-volume-high"></i></button>
                <input type="range" min="0" max="100" step="1" id="fm-volume" class="fm-range">
                <span class="fm-volval" id="fm-volval">70</span>
            </div>
        </div>
    `;
    document.documentElement.appendChild(root);

    // Drag by the header (mobile) — same pattern as the fork's FAB and
    // PhoneSocial launcher: store px offsets, suppress the click on a drag.
    const head = root.querySelector('#fm-head');
    let start = null;
    head.addEventListener('touchstart', (event) => {
        const touch = event.touches[0];
        start = { x: touch.clientX, y: touch.clientY, top: root.offsetTop, right: settings().widgetRight, moved: false };
    }, { passive: true });
    head.addEventListener('touchmove', (event) => {
        if (!start) return;
        const touch = event.touches[0];
        const dy = touch.clientY - start.y;
        if (Math.abs(dy) > 6) start.moved = true;
        const top = Math.max(40, Math.min(window.innerHeight - 80, start.top + dy));
        root.style.top = `${Math.round(top)}px`;
        event.preventDefault();
    }, { passive: false });
    head.addEventListener('touchend', () => {
        if (start && start.moved) {
            settings().widgetTop = root.offsetTop;
            saveSettingsDebounced();
            S.dragging = true;
            setTimeout(() => { S.dragging = false; }, 240);
        }
        start = null;
    });

    registerWidgetHandlers();
    applyWidgetState();
    applyWidgetPosition();
}

function registerWidgetHandlers() {
    const root = document.getElementById('fm-widget');
    if (!root || root.dataset.bound === '1') return;
    root.dataset.bound = '1';

    root.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (button) {
            if (S.dragging) return;
            switch (button.id) {
                case 'fm-collapse': toggleCollapsed(); return;
                case 'fm-toggle': togglePlayback(); return;
                case 'fm-next': nextTrack(); return;
                case 'fm-prev': prevTrack(); return;
                case 'fm-shuffle':
                    settings().shuffle = !settings().shuffle;
                    saveSettingsDebounced();
                    renderControls();
                    return;
                case 'fm-loop':
                    settings().loop = !settings().loop;
                    saveSettingsDebounced();
                    renderControls();
                    return;
                case 'fm-mute':
                    settings().muted = !settings().muted;
                    saveSettingsDebounced();
                    Engine.setVolume();
                    renderControls();
                    return;
                case 'fm-open-settings': openMusicSettings(); return;
                default: break;
            }
            if (button.dataset.src) {
                setSource(button.dataset.src);
                return;
            }
            if (button.dataset.mood) {
                settings().lastMood = button.dataset.mood;
                saveSettingsDebounced();
                renderMoodChips();
                return;
            }
        }
        if (event.target.closest('#fm-head')) {
            // Tap-to-OPEN only — never tap-to-close. The header is also the drag
            // handle, so a drag that moved less than the 6px threshold ended in a
            // real `click`, silently collapsing the body: "all the controls just
            // disappeared". Collapsing is the chevron's job (#fm-collapse).
            if (settings().widgetCollapsed) toggleCollapsed();
        }
    });

    const volume = root.querySelector('#fm-volume');
    volume.addEventListener('input', () => {
        settings().volume = Number(volume.value);
        document.getElementById('fm-volval').textContent = String(volume.value);
        Engine.setVolume();
        saveSettingsDebounced();
    });
}

function applyWidgetPosition() {
    const root = document.getElementById('fm-widget');
    if (!root) return;
    // vh anchoring: this device does not honour bottom-anchoring for fixed
    // elements inside transformed containing blocks, so never use bottom:.
    root.style.position = 'fixed';
    root.style.top = `${Math.max(40, Math.min(window.innerHeight - 60, Number(settings().widgetTop) || 132))}px`;
    root.style.right = `${Math.max(4, Number(settings().widgetRight) || 10)}px`;
    root.style.transform = 'none';
    root.style.animation = 'none';
}

function applyWidgetState() {
    const root = document.getElementById('fm-widget');
    if (!root) return;
    const visible = settings().enabled && settings().showWidget;
    root.style.display = visible ? '' : 'none';
    root.classList.toggle('fm-collapsed', !!settings().widgetCollapsed);
}

function toggleCollapsed() {
    settings().widgetCollapsed = !settings().widgetCollapsed;
    saveSettingsDebounced();
    applyWidgetState();
}

function setSource(source) {
    if (!['local', 'youtube', 'spotify'].includes(source)) return;
    settings().source = source;
    saveSettingsDebounced();
    document.querySelectorAll('#fm-widget .fm-src').forEach((button) => {
        button.classList.toggle('is-active', button.dataset.src === source);
    });
    if (source === 'youtube') ensureYouTubeApi();
    pushMusicPrompt();
}

function renderControls() {
    const shuffle = document.getElementById('fm-shuffle');
    const loop = document.getElementById('fm-loop');
    const mute = document.getElementById('fm-mute');
    const volume = document.getElementById('fm-volume');
    const volval = document.getElementById('fm-volval');
    if (shuffle) shuffle.classList.toggle('is-active', !!settings().shuffle);
    if (loop) loop.classList.toggle('is-active', !!settings().loop);
    // Volume 0 counts as silent too. A full-speaker icon beside a silent player is
    // exactly how "it plays but I hear nothing" gets misread as "playback is broken".
    const silent = !!settings().muted || Number(settings().volume) <= 0;
    if (mute) {
        mute.classList.toggle('is-active', silent);
        mute.innerHTML = silent ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
    }
    if (volume) volume.value = String(settings().volume);
    if (volval) volval.textContent = String(settings().volume);
}

function renderMoodChips() {
    const holder = document.getElementById('fm-moods');
    if (!holder) return;
    const moods = ['any'].concat(S.moods);
    holder.innerHTML = moods.map(mood => {
        const active = (settings().lastMood || 'any') === mood;
        const label = mood === 'any' ? 'Any mood' : mood;
        const count = mood === 'any' ? S.library.length : S.library.filter(t => t.mood === mood).length;
        return `<button class="fm-chip${active ? ' is-active' : ''}" data-mood="${escapeHtml(mood)}">${escapeHtml(label)} <span class="fm-count">${count}</span></button>`;
    }).join('');
}

function renderNowPlaying() {
    const title = document.getElementById('fm-title');
    const sub = document.getElementById('fm-sub');
    if (!title || !sub) return;
    if (!S.current) {
        title.textContent = 'Nothing playing';
        if (settings().source === 'spotify') {
            sub.textContent = spotifyStatusLine();
        } else if (settings().source === 'youtube') {
            sub.textContent = 'YouTube ready — press play';
        } else {
            sub.textContent = S.library.length ? 'Pick a mood or press play' : 'Library empty — add music in settings';
        }
        renderArt('');
        return;
    }
    title.textContent = S.current.title;
    const bits = [];
    if (S.current.channel) bits.push(S.current.channel);
    if (S.current.mood) bits.push(S.current.mood);
    bits.push(S.current.source);
    sub.textContent = bits.join(' · ');
    renderArt(S.current.art);
}

/** Album art. Spotify art is proxied because its CDN blocks cross-origin reads. */
function renderArt(url) {
    const holder = document.getElementById('fm-art');
    if (!holder) return;
    if (!url) {
        holder.innerHTML = '<i class="fa-solid fa-music"></i>';
        return;
    }
    const src = url.startsWith('http')
        ? `${MUSIC_API}/img?url=${encodeURIComponent(url)}`
        : url;
    holder.innerHTML = `<img src="${escapeHtml(src)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('i'),{className:'fa-solid fa-music'}))">`;
}

function setPlayingUI(playing) {
    S.playing = playing;
    const toggle = document.getElementById('fm-toggle');
    if (toggle) toggle.innerHTML = playing ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
    const root = document.getElementById('fm-widget');
    if (root) root.classList.toggle('fm-playing', playing);
}

/** True when the in-tab Spotify player can actually receive commands. */
function spotifyReady() {
    return !!(spotifyModule && typeof spotifyModule.playerReady === 'function' && spotifyModule.playerReady());
}

/**
 * One honest sentence about the Spotify source.
 *
 * The old line said "connected" whenever tokens existed and "not connected" whenever
 * the module had not loaded — so it could claim a working player while ▶ had nothing
 * to drive, and blame the account when the real problem was a failed import. Name the
 * actual state, including the one that matters: is the in-tab player running?
 */
function spotifyStatusLine() {
    if (!String(settings().spotifyClientId || '').trim()) return 'Spotify: add your Client ID in settings';
    if (!spotifyModule) {
        return spotifyLoadingFailed ? 'Spotify: player module failed to load' : 'Spotify: loading player…';
    }
    if (!spotifyModule.isConnected()) return 'Spotify not connected — tap the gear';
    // Device mode is the path that actually works when the browser blocks Spotify's
    // playback service, so lead with it and don't let a stale SDK failure mask it.
    const device = String(settings().spotifyDeviceName || '').trim();
    if (device) return `Spotify → ${device}`;
    // A recorded SDK failure beats every other guess — say so instead of showing a
    // generic state while the player is known-broken.
    const failure = typeof spotifyModule.connectionError === 'function' ? spotifyModule.connectionError() : null;
    if (failure && !spotifyReady()) {
        // The in-tab player cannot run in this browser (usually the browser DNS-blocking
        // Spotify). Point at the one thing that does work instead of showing a dead state.
        return 'In-tab player blocked — pick a device in settings';
    }
    if (!spotifyReady()) return 'Spotify signed in — press play, or pick a device in settings';
    return 'Spotify connected — press play';
}

/**
 * Decide why a Spotify action cannot proceed, if it cannot. Returns a reason
 * string, or null when the account is ready. Drives the guidance below so the
 * button never fails silently.
 */
function spotifyBlockedReason() {
    if (!String(settings().spotifyClientId || '').trim()) {
        return 'no-client-id';
    }
    // !spotifyModule means the dynamic import itself failed — a different
    // problem from an unconnected account, and worth saying out loud.
    if (!spotifyModule) {
        return spotifyLoadingFailed ? 'module-missing' : 'not-connected';
    }
    if (!spotifyModule.isConnected()) {
        return 'not-connected';
    }
    return null;
}

let spotifyLoadingFailed = false;

function guideSpotifySetup(reason) {
    console.warn('[fork-music] Spotify blocked:', reason, {
        clientIdLength: String(settings().spotifyClientId || '').length,
        hasToken: !!(settings().spotifyToken && settings().spotifyToken.refresh_token),
        moduleLoaded: !!spotifyModule,
    });
    if (reason === 'no-client-id') {
        toastMsg('Spotify: paste your Client ID in music settings first');
    } else if (reason === 'module-missing') {
        toastMsg('Spotify: the player module failed to load — check the console');
    } else {
        toastMsg('Spotify: press "Connect Spotify" in music settings to sign in');
    }
    // Open the settings surface — the floating panel when the drawer is shut.
    try { document.getElementById('fm-widget')?.classList.remove('fm-collapsed'); } catch { /* noop */ }
    if (!document.getElementById('fm-settings-inline')) openMusicSettings();
}

function togglePlayback() {
    console.log('[fork-music] play toggled', { source: settings().source, playing: S.playing, paused: S.paused });
    if (settings().source === 'spotify') {
        const reason = spotifyBlockedReason();
        if (reason) {
            guideSpotifySetup(reason);
            return;
        }
        void loadSpotify()
            .then(async (module) => {
                // ⚠️ `toggle()` returns false when there is nothing to toggle yet — a
                // cold SDK player, or (in device mode) a device with no loaded track.
                // It used to hit `if (!sdkPlayer) return false` and do NOTHING at all:
                // no toast, no error, no request. Start music instead.
                const handled = await module.toggle();
                if (handled) return handled;
                console.log('[fork-music] Spotify cold start — nothing to toggle, playing instead');
                return playSpotifySearch();
            })
            .catch((error) => {
                console.error('[fork-music] Spotify toggle failed', error);
                toastMsg(`Spotify: ${error.message}`);
            });
        return;
    }
    // ── YouTube: local files are meaningless here, search by mood instead.
    if (settings().source === 'youtube') {
        if (S.ytPlayer && S.paused) {
            try {
                S.ytPlaybackWanted = true;
                S.ytPlayer.playVideo();
                setPlayingUI(true);
                return;
            } catch { /* fall through to a fresh search */ }
        }
        if (S.playing && S.ytPlayer) {
            try {
                S.ytPlayer.pauseVideo();
                setPlayingUI(false);
                S.paused = true;
                return;
            } catch { /* fall through */ }
        }
        void playYouTubeForMood();
        return;
    }

    // ── Local (and anything else that resolves through the library).
    if (S.paused && Engine.current() && Engine.current().src) {
        void Engine.resume().then(() => { S.paused = false; setPlayingUI(true); });
        return;
    }
    if (S.playing) {
        Engine.pause();
        S.paused = true;
        setPlayingUI(false);
        return;
    }
    const pool = filteredTracks();
    if (!pool.length) {
        toastMsg('Library is empty — add music in the extension settings');
        return;
    }
    S.queue = pool;
    S.queueIndex = 0;
    void playTrack(pool[0], { announce: false });
}

/**
 * Search YouTube using the active mood and play the result. Retries a handful
 * of times if the chosen video turns out to be unplayable (uploader blocks
 * embedding, removed video, etc.) instead of dead-ending on one bad pick.
 */
async function playYouTubeForMood(attempt = 0) {
    const query = remoteQuery({ vary: attempt > 0 });
    const result = await searchYouTube(query);
    if (!result) return false;
    if (S.ytLastId && result.id === S.ytLastId && attempt < 2) {
        return playYouTubeForMood(attempt + 1);
    }
    S.ytLastId = result.id;
    const ok = await playYouTubeTrack(result);
    if (!ok && attempt < 2) {
        return playYouTubeForMood(attempt + 1);
    }
    return ok;
}

function escapeHtml(text) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Progress bar refresh (also keeps the widget in step with the audio element).
setInterval(() => {
    const fill = document.getElementById('fm-progress-fill');
    if (!fill) return;
    const audio = Engine.current();
    if (!audio || !audio.duration || !isFinite(audio.duration)) {
        fill.style.width = '0%';
        return;
    }
    fill.style.width = `${Math.min(100, (audio.currentTime / audio.duration) * 100)}%`;
}, 500);

// Re-anchor the widget if a third-party extension re-parents or transforms us.
setInterval(() => {
    const root = document.getElementById('fm-widget');
    if (!root) return;
    if (root.parentElement !== document.documentElement) {
        document.documentElement.appendChild(root);
    }
    const htmlTransform = getComputedStyle(document.documentElement).transform;
    if (htmlTransform === 'matrix(1, 0, 0, 1, 0, 0)') {
        document.documentElement.style.transform = 'none';
    }
}, 1600);

// ── Settings panel ──────────────────────────────────────────────────────────
// The settings UI is injected into ST's Extensions drawer (#extensions_settings)
// — the proven fork pattern — so it is reachable without relying on Popup APIs.
// The widget's gear either scrolls the drawer open to it or shows the floating
// copy when the drawer is not available.
function openMusicSettings() {
    openSettingsDrawer();

    const inline = document.getElementById('fm-settings-inline');
    if (inline) {
        inline.remove();
        return;
    }
    const panel = el('div', { id: 'fm-settings-inline', class: 'fm-settings-inline' });
    panel.innerHTML = settingsPanelHtml();
    document.documentElement.appendChild(panel);
    bindSettingsPanel(panel);
}

/** Open ST's Extensions drawer so the settings page is on screen. */
function openSettingsDrawer() {
    try {
        const toggle = document.querySelector('.drawer-toggle[data-drawer="extensions"]')
            || document.querySelector('#extensions-settings-button');
        if (toggle) {
            toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }
    } catch (error) {
        console.warn('[fork-music] could not open the extensions drawer', error);
    }
}

/** Inject the settings page into ST's extensions drawer. */
function injectSettingsIntoDrawer() {
    const holder = document.getElementById('extensions_settings');
    if (!holder || document.getElementById('fm-settings-drawer')) return;
    const block = el('div', { id: 'fm-settings-drawer', class: 'fm-settings-drawer' });
    block.innerHTML = `<div class="fm-set-title">Fork Music</div>` + settingsPanelHtml({ forDrawer: true });
    holder.appendChild(block);
    bindSettingsPanel(block);
}

function settingsPanelHtml({ forDrawer = false } = {}) {
    const closeRow = forDrawer ? '' : `
        <div class="fm-set-head">
            <b>Fork Music</b>
            <button class="fm-icon" id="fm-set-close"><i class="fa-solid fa-xmark"></i></button>
        </div>`;
    return `
        <div class="fm-set-body">
            ${closeRow}
            <label class="fm-row"><span>Enable player</span><input type="checkbox" id="fm-set-enabled" ${settings().enabled ? 'checked' : ''}></label>
            <label class="fm-row"><span>Show floating widget</span><input type="checkbox" id="fm-set-widget" ${settings().showWidget ? 'checked' : ''}></label>
            <label class="fm-row"><span>Crossfade (ms)</span><input type="number" min="0" max="8000" step="100" id="fm-set-fade" value="${settings().fadeMs}"></label>
            <label class="fm-row"><span>Loop track when alone</span><input type="checkbox" id="fm-set-loop" ${settings().loop ? 'checked' : ''}></label>
            <label class="fm-row"><span>Tell the model what's playing</span><input type="checkbox" id="fm-set-inject" ${settings().injectPrompt ? 'checked' : ''}></label>
            <hr>
            <div class="fm-set-title">Local library</div>
            <div class="fm-lib-actions">
                <button class="fm-btn" id="fm-lib-refresh"><i class="fa-solid fa-rotate"></i> Rescan</button>
                <button class="fm-btn" id="fm-lib-upload"><i class="fa-solid fa-upload"></i> Upload audio</button>
                <input type="file" id="fm-lib-file" accept="audio/*" multiple hidden>
                <input type="text" id="fm-lib-folder" placeholder="mood folder (e.g. combat)" class="fm-input">
            </div>
            <div class="fm-lib-note" id="fm-lib-note"></div>
            <div class="fm-lib-list" id="fm-lib-list"></div>
            <hr>
            <div class="fm-set-title">YouTube</div>
            <label class="fm-row"><span>Data API v3 key (optional)</span><input type="password" id="fm-set-yt" class="fm-input" value="${escapeHtml(settings().youtubeApiKey || '')}" placeholder="leave blank"></label>
            <div class="fm-lib-note">Works with no key at all — search runs through the keyless Piped frontend. A key is only an optional upgrade: paste an AIza… key here (YouTube Data API v3 enabled, never referrer-restricted) and it is used first, with Piped as the fallback.</div>
            <hr>
            <div class="fm-set-title">Spotify</div>
            <label class="fm-row"><span>Client ID</span><input type="text" id="fm-set-sp" class="fm-input" value="${escapeHtml(settings().spotifyClientId || '')}" placeholder="Spotify app client id"></label>
            <div class="fm-lib-note">Playback control needs Spotify Premium. In your Spotify app's settings, add this exact Redirect URI:<br><code>${escapeHtml(spotifyRedirectUri())}</code></div>
            <div class="fm-lib-note" id="fm-sp-status"></div>
            <div class="fm-lib-actions">
                <button class="fm-btn" id="fm-sp-connect"><i class="fa-brands fa-spotify"></i> Connect Spotify</button>
                <button class="fm-btn" id="fm-sp-disconnect"><i class="fa-solid fa-link-slash"></i> Disconnect</button>
            </div>
            <div class="fm-set-title">Playback device</div>
            <div class="fm-lib-note">Play through a Spotify app instead of this tab. Needed when the browser can't run the in-tab player — the transport controls then drive the device you pick, and nothing else on your account.</div>
            <label class="fm-row"><span>Device</span><select id="fm-sp-device" class="fm-input"><option value="">In-tab player (Spotify SDK)</option></select></label>
            <div class="fm-lib-actions">
                <button class="fm-btn" id="fm-sp-devices"><i class="fa-solid fa-rotate"></i> Find my devices</button>
            </div>
        </div>
    `;
}

function bindSettingsPanel(root) {
    if (!root) return;
    const bind = (id, handler) => {
        const node = root.querySelector(`#${id}`);
        if (node) node.addEventListener('change', handler);
        return node;
    };

    bind('fm-set-enabled', (event) => { settings().enabled = event.target.checked; saveSettingsDebounced(); applyWidgetState(); pushMusicPrompt(); });
    bind('fm-set-widget', (event) => { settings().showWidget = event.target.checked; saveSettingsDebounced(); applyWidgetState(); });
    bind('fm-set-fade', (event) => { settings().fadeMs = Math.max(0, Number(event.target.value) || 0); saveSettingsDebounced(); });
    bind('fm-set-loop', (event) => { settings().loop = event.target.checked; saveSettingsDebounced(); renderControls(); });
    bind('fm-set-inject', (event) => { settings().injectPrompt = event.target.checked; saveSettingsDebounced(); pushMusicPrompt(); });
    bind('fm-set-yt', (event) => { settings().youtubeApiKey = event.target.value.trim(); saveSettingsDebounced(); });
    bind('fm-set-sp', (event) => { settings().spotifyClientId = event.target.value.trim(); saveSettingsDebounced(); });

    const close = root.querySelector('#fm-set-close');
    if (close) close.addEventListener('click', () => { const panel = document.getElementById('fm-settings-inline'); if (panel) panel.remove(); });

    const refresh = root.querySelector('#fm-lib-refresh');
    if (refresh) refresh.addEventListener('click', () => { void loadLibrary().then(() => { renderLibrary(root); updateLibNote(root); }); });

    const upload = root.querySelector('#fm-lib-upload');
    const fileInput = root.querySelector('#fm-lib-file');
    if (upload && fileInput) {
        upload.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
            const folderInput = root.querySelector('#fm-lib-folder');
            const folder = folderInput ? folderInput.value.trim() : '';
            for (const file of Array.from(fileInput.files || [])) {
                await uploadTrack(file, folder);
            }
            fileInput.value = '';
            await loadLibrary();
            updateLibNote(root);
        });
    }

    const spConnect = root.querySelector('#fm-sp-connect');
    if (spConnect) spConnect.addEventListener('click', () => {
        void connectSpotify().then(() => setTimeout(() => {
            // Pick up tokens if the user completed the round-trip in this tab.
            void loadSpotify().then((module) => { module.handleAuthCallback(); renderSpotifyStatus(); }).catch(() => { });
        }, 800));
    });

    const spDisconnect = root.querySelector('#fm-sp-disconnect');
    if (spDisconnect) spDisconnect.addEventListener('click', async () => {
        try {
            const module = await loadSpotify();
            module.disconnectSpotify();
            module.stop();
        } catch (error) {
            console.warn('[fork-music] disconnect failed', error);
        }
        renderSpotifyStatus();
        renderNowPlaying();
    });

    // ── Playback device (device mode) ───────────────────────────────────────
    // Choosing a device routes every Spotify command at it with ?device_id=, which is
    // what lets the transport work without the in-tab SDK.
    const spDevice = root.querySelector('#fm-sp-device');
    if (spDevice) spDevice.addEventListener('change', () => {
        const value = String(spDevice.value || '');
        void loadSpotify().then((module) => {
            if (!value) {
                module.setDevice('', '');
                toastMsg('Spotify: using the in-tab player');
            } else {
                const option = spDevice.options[spDevice.selectedIndex];
                const label = option ? option.textContent : value;
                module.setDevice(value, label);
                toastMsg(`Spotify → ${label}`);
            }
            renderSpotifyStatus();
            renderNowPlaying();
        }).catch((error) => toastMsg(`Spotify: ${error.message}`));
    });

    const spDevices = root.querySelector('#fm-sp-devices');
    if (spDevices) spDevices.addEventListener('click', () => {
        void loadSpotify()
            .then((module) => refreshDeviceOptions(module, root))
            .catch((error) => toastMsg(`Spotify: ${error.message}`));
    });

    renderSpotifyStatus();

    // Populate the playback-device picker up front, so it is usable without the user
    // having to know about the "Find my devices" button.
    if (settings().source === 'spotify' && String(settings().spotifyClientId || '').trim()) {
        void loadSpotify()
            .then((module) => refreshDeviceOptions(module, root, { quiet: true }))
            .catch(() => { /* the picker simply stays empty */ });
    }

    renderLibrary(root);
    updateLibNote(root);
}

async function uploadTrack(file, folder) {
    try {
        const form = new FormData();
        form.append('audio', file);
        form.append('folder', folder || '');
        const response = await fetch(`${MUSIC_API}/upload`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: form,
        });
        if (!response.ok) {
            const data = await response.json().catch(() => null);
            throw new Error((data && data.error) || `HTTP ${response.status}`);
        }
        toastMsg(`Added ${file.name}`);
    } catch (error) {
        console.error('[fork-music] upload failed', error);
        toastMsg(`Upload failed: ${error.message}`);
    }
}

function renderLibrary(root = document) {
    const list = root.querySelector('#fm-lib-list');
    if (!list) return;
    if (!S.library.length) {
        list.innerHTML = '<div class="fm-lib-note">No tracks yet. Upload audio or drop files into <code>data/default-user/music/&lt;mood&gt;/</code> and press Rescan.</div>';
        return;
    }
    list.innerHTML = S.library.map(track => `
        <div class="fm-lib-row" data-id="${escapeHtml(track.id)}">
            <button class="fm-icon fm-lib-play" title="Play"><i class="fa-solid fa-play"></i></button>
            <div class="fm-lib-info">
                <div class="fm-lib-title">${escapeHtml(track.title)}</div>
                <div class="fm-lib-path">${escapeHtml(track.path)}</div>
            </div>
            <input class="fm-input fm-lib-mood" value="${escapeHtml(track.mood)}" title="Mood tag">
            <button class="fm-icon fm-lib-del" title="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>
    `).join('');

    list.querySelectorAll('.fm-lib-row').forEach((row) => {
        const id = row.dataset.id;
        const track = S.library.find(t => t.id === id);
        row.querySelector('.fm-lib-play').addEventListener('click', () => { if (track) void playTrack(track, { announce: false }); });
        row.querySelector('.fm-lib-del').addEventListener('click', async () => {
            try {
                const response = await fetch(`${MUSIC_API}/delete`, {
                    method: 'POST',
                    headers: headers({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ path: id }),
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                await loadLibrary();
                updateLibNote(row.closest('.fm-settings-inline, .fm-settings-drawer') || document);
            } catch (error) {
                toastMsg(`Delete failed: ${error.message}`);
            }
        });
        row.querySelector('.fm-lib-mood').addEventListener('change', async (event) => {
            try {
                await fetch(`${MUSIC_API}/meta`, {
                    method: 'POST',
                    headers: headers({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ path: id, mood: event.target.value }),
                });
                await loadLibrary();
            } catch (error) {
                console.warn('[fork-music] mood save failed', error);
            }
        });
    });
}

/** Re-render every mounted settings surface (drawer copy + floating copy). */
function renderAllPanels() {
    ['fm-settings-drawer', 'fm-settings-inline'].forEach((id) => {
        const panel = document.getElementById(id);
        if (panel) {
            renderLibrary(panel);
            updateLibNote(panel);
        }
    });
}

function updateLibNote(root = document) {
    const note = root.querySelector('#fm-lib-note');
    if (!note) return;
    note.textContent = `${S.library.length} track(s) · moods: ${S.moods.length ? S.moods.join(', ') : 'none'}`;
}

// ── Slash command ───────────────────────────────────────────────────────────
function registerSlashCommands() {
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'music',
        returns: 'music player control confirmation',
        helpString: 'Control the fork music player. Use <code>/music play mood or title</code>, <code>/music next</code>, <code>/music stop</code>, <code>/music volume 40</code>, or <code>/music source youtube</code>.',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'mood', description: 'Mood or title to play', typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'volume', description: 'Set volume 0-100', typeList: [ARGUMENT_TYPE.NUMBER] }),
            SlashCommandNamedArgument.fromProps({ name: 'source', description: 'local, youtube or spotify', typeList: [ARGUMENT_TYPE.STRING] }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({ description: 'play <query> | next | prev | stop | resume | pause | rescan', typeList: [ARGUMENT_TYPE.STRING], isRequired: false }),
        ],
        callback: async (args, value) => {
            const positional = String(value || '').trim();
            if (args.volume !== undefined) {
                settings().volume = Math.max(0, Math.min(100, Number(args.volume) || 0));
                Engine.setVolume();
                renderControls();
                saveSettingsDebounced();
                return `Volume set to ${settings().volume}`;
            }
            if (args.source) {
                setSource(String(args.source).trim().toLowerCase());
                return `Source is now ${settings().source}`;
            }
            if (args.mood) {
                const ok = await playForMood(String(args.mood));
                return ok ? `Playing something for "${args.mood}"` : 'No match found';
            }
            const [verb, ...rest] = positional.split(/\s+/);
            const query = rest.join(' ');
            switch ((verb || '').toLowerCase()) {
                case 'play':
                case '': {
                    if (!query) { togglePlayback(); return 'Toggled playback'; }
                    const ok = await playForMood(query);
                    return ok ? `Playing "${query}"` : `Nothing matched "${query}"`;
                }
                case 'next': nextTrack(); return 'Next track';
                case 'prev': prevTrack(); return 'Previous track';
                case 'stop': await Engine.stop(); setPlayingUI(false); return 'Music stopped';
                case 'pause': Engine.pause(); setPlayingUI(false); S.paused = true; return 'Paused';
                case 'resume': await Engine.resume(); setPlayingUI(true); S.paused = false; return 'Resumed';
                case 'rescan': await loadLibrary(); return `Library rescan: ${S.library.length} tracks`;
                default:
                    return 'Unknown /music action';
            }
        },
    }));
}

// ── YouTube source (staged: needs a Data API v3 key) ────────────────────────
let ytApiPromise = null;

function ensureYouTubeApi() {
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve) => {
        if (window.YT && window.YT.Player) return resolve();
        window.onYouTubeIframeAPIReady = () => resolve();
        const script = document.createElement('script');
        script.src = 'https://www.youtube.com/iframe_api';
        document.head.appendChild(script);
    });
    return ytApiPromise;
}

function stopYouTube() {
    S.ytPlaybackWanted = false;
    try {
        if (S.ytPlayer && typeof S.ytPlayer.stopVideo === 'function') S.ytPlayer.stopVideo();
    } catch { /* player not ready */ }
}

/** Official YouTube Data API v3 — requires a key (and, these days, billing). */
async function searchYouTubeOfficial(query, key) {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&videoEmbeddable=true&q=${encodeURIComponent(query)}&key=${encodeURIComponent(key)}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`YouTube API HTTP ${response.status}`);
    const data = await response.json();
    const item = data.items && data.items[0];
    if (!item) return null;
    return {
        id: item.id.videoId,
        title: item.snippet.title,
        channel: item.snippet.channelTitle,
        thumb: item.snippet.thumbnails && item.snippet.thumbnails.default ? item.snippet.thumbnails.default.url : '',
    };
}

/**
 * Keyless search via the fork's own proxy.
 *
 * The browser cannot talk to Piped directly: those instances send no
 * Access-Control-Allow-Origin header, so every request died with a CORS error
 * / ERR_FAILED (and a couple have broken TLS). The server fetches instead —
 * no CORS in server-to-server — and pre-checks embeddability with oEmbed so we
 * stop landing on videos that block iframe playback.
 */
async function searchYouTubePipedImpl(query) {
    const response = await fetch(`${MUSIC_API}/yt/search?q=${encodeURIComponent(query)}`, {
        headers: headers(),
    });
    if (!response.ok) {
        const detail = await response.json().catch(() => null);
        const reason = detail && detail.error ? detail.error : `HTTP ${response.status}`;
        throw new Error(reason);
    }
    const data = await response.json();
    if (!data || !data.id) throw new Error('Search returned no usable video');
    if (data.unverified) {
        console.warn('[fork-music] no embeddable result verified for this query — trying the best guess');
    }
    return {
        id: data.id,
        title: data.title || 'YouTube',
        channel: data.channel || '',
        thumb: '',
        source: 'piped',
    };
}

async function searchAndPlayYouTube(query) {
    const result = await searchYouTube(query);
    if (!result) return false;
    return playYouTubeTrack(result);
}

function looksLikeVideoId(value) {
    return typeof value === 'string' && /^[\w-]{11}$/.test(value.trim());
}

/**
 * Rebuild the YouTube mount point. Passing an element that still holds a
 * previous iframe confuses the API ("Invalid video id"), so the mount is
 * always recreated fresh.
 */
function freshYouTubeMount() {
    const existing = document.getElementById('fm-yt-holder');
    if (existing) existing.remove();
    const holder = document.createElement('div');
    holder.id = 'fm-yt-holder';
    // Off-screen but still a real box — the IFrame API needs a laid-out target.
    holder.style.cssText = 'position:fixed;width:2px;height:2px;left:-9999px;top:0;overflow:hidden;';
    document.documentElement.appendChild(holder);
    return holder;
}

/**
 * The mount node is created once and NEVER removed. The IFrame API keeps a
 * reference to it, and replacing the node mid-flight is what breaks playback.
 * Only the player object inside it is rebuilt.
 */
function youtubeMount() {
    let holder = document.getElementById('fm-yt-holder');
    if (holder) return holder;
    holder = document.createElement('div');
    holder.id = 'fm-yt-holder';
    // Off-screen but laid out — the API needs a real box to size its iframe.
    holder.style.cssText = 'position:fixed;width:2px;height:2px;left:-9999px;top:0;overflow:hidden;';
    document.documentElement.appendChild(holder);
    return holder;
}

function destroyYouTubePlayer() {
    try {
        if (S.ytPlayer && typeof S.ytPlayer.destroy === 'function') S.ytPlayer.destroy();
    } catch (error) {
        console.warn('[fork-music] could not destroy the YouTube player', error);
    }
    S.ytPlayer = null;
    // Clear any iframe the API left behind so a rebuild starts clean.
    const holder = document.getElementById('fm-yt-holder');
    if (holder) holder.innerHTML = '';
}

/** Resolve once the player reports ready, or reject on a timeout. */
function waitForPlayerReady(player, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(value);
        };
        const timer = setTimeout(() => finish(reject, new Error('YouTube player timed out')), timeoutMs);

        const previous = player.__fmReadyHandler;
        player.__fmReadyHandler = (event) => {
            if (typeof previous === 'function') {
                try { previous(event); } catch { /* noop */ }
            }
            finish(resolve, event.target);
        };
        player.addEventListener('onReady', player.__fmReadyHandler);
    });
}

function setYouTubeVolume(player) {
    try {
        if (player && typeof player.setVolume === 'function') player.setVolume(settings().volume);
    } catch { /* not ready yet */ }
}

async function playYouTubeTrack(track) {
    const videoId = String(track && track.id ? track.id : '').trim();
    if (!looksLikeVideoId(videoId)) {
        console.error('[fork-music] refusing to play — bad video id:', JSON.stringify(videoId), track);
        toastMsg('YouTube gave an unusable video id — try another track');
        return false;
    }

    try {
        await ensureYouTubeApi();
    } catch (error) {
        console.error('[fork-music] YouTube IFrame API unavailable', error);
        toastMsg('YouTube player could not load');
        return false;
    }

    // Local audio and YouTube must never overlap.
    void Engine.stop(200);
    S.current = { id: videoId, title: track.title, channel: track.channel, mood: '', source: 'youtube' };
    renderNowPlaying();

    const state = window.YT && window.YT.PlayerState ? window.YT.PlayerState : { PLAYING: 1, PAUSED: 2, ENDED: 0 };

    const handleError = (code) => {
        const messages = {
            2: 'YouTube rejected that video id',
            5: 'This video cannot play in an embedded player',
            100: 'That video was removed or made private',
            101: 'This uploader blocks playback outside YouTube',
            150: 'This uploader blocks playback outside YouTube',
        };
        const message = messages[code] || `YouTube playback error ${code}`;
        console.error('[fork-music] YouTube player error', code, message);
        toastMsg(message);
        setPlayingUI(false);
    };

    try {
        destroyYouTubePlayer();
        const mount = youtubeMount();

        // No videoId at construction time: the API validated that argument and
        // rejected ids it should have accepted. We load it ourselves instead.
        const player = new window.YT.Player(mount, {
            height: '2',
            width: '2',
            playerVars: {
                autoplay: 1,
                controls: 0,
                playsinline: 1,
                rel: 0,
                origin: location.origin,
            },
            events: {
                onReady: (event) => {
                    S.ytPlaybackWanted = true;
                    if (!S.ytPlaybackWanted) return;
                    setYouTubeVolume(event.target);
                    try {
                        // Next tick, and a plain string, so nothing re-validates it.
                        setTimeout(() => {
                            if (!S.ytPlaybackWanted) return;
                            try {
                                event.target.loadVideoById({ videoId: String(videoId) });
                                event.target.playVideo();
                            } catch (error) {
                                console.error('[fork-music] loadVideoById failed', error);
                                handleError(0);
                            }
                        }, 0);
                    } catch (error) {
                        console.error('[fork-music] YouTube start failed', error);
                        handleError(0);
                    }
                },
                onStateChange: (event) => {
                    if (!S.ytPlaybackWanted) return;
                    if (event.data === state.PLAYING) {
                        setPlayingUI(true);
                        return;
                    }
                    if (event.data === state.PAUSED || event.data === state.ENDED) {
                        setPlayingUI(false);
                    }
                },
                onError: (event) => {
                    if (!S.ytPlaybackWanted) return;
                    handleError(event.data);
                },
            },
        });

        S.ytPlayer = player;
        S.ytPlaybackWanted = true;
        await waitForPlayerReady(player).catch((error) => {
            console.warn('[fork-music] YouTube player never reported ready:', error.message);
        });
        setYouTubeVolume(player);
        toastMsg(`♪ ${track.title}`);
        return true;
    } catch (error) {
        console.error('[fork-music] YouTube playback failed', error);
        toastMsg('YouTube playback failed');
        setPlayingUI(false);
        return false;
    }
}

// ── Spotify source (staged: needs a client id + OAuth) ──────────────────────
async function connectSpotify() {
    try {
        const module = await loadSpotify();
        await module.connectSpotify();
    } catch (error) {
        console.error('[fork-music] Spotify connect failed', error);
        toastMsg(`Spotify: ${error.message}`);
    }
}

function disconnectSpotify() {
    void loadSpotify().then(module => module.disconnectSpotify()).catch(() => { });
}

// Spotify lives in its own lazily-imported module (spotify.js) so the SDK and
// OAuth code are never parsed unless the user actually picks that source.
let spotifyModule = null;
let spotifyModulePromise = null;

function loadSpotify() {
    if (spotifyModule) return Promise.resolve(spotifyModule);
    if (!spotifyModulePromise) {
        spotifyModulePromise = import(`/${extensionFolderPath}/spotify.js`)
            .then((module) => {
                spotifyModule = module;
                return module;
            })
            .catch((error) => {
                spotifyModulePromise = null;
                spotifyLoadingFailed = true;
                console.error('[fork-music] spotify.js failed to load', error);
                throw error;
            });
    }
    return spotifyModulePromise;
}

function spotifyRedirectUri() {
    return `${location.origin}${MUSIC_API}/spotify/callback`;
}

/**
 * Populate the playback-device <select>. The device list comes from Spotify via the
 * fork server, so this works even when the browser cannot resolve api.spotify.com.
 */
async function refreshDeviceOptions(module, root, { quiet = false } = {}) {
    const select = root.querySelector('#fm-sp-device');
    if (!select) return;
    const list = await module.availableDevices();
    const current = settings().spotifyDeviceId || '';
    select.innerHTML = '<option value="">In-tab player (Spotify SDK)</option>'
        + list.map((device) => `<option value="${escapeHtml(device.id)}"${device.id === current ? ' selected' : ''}>`
            + `${escapeHtml(device.name)}${device.type ? ` (${escapeHtml(device.type)})` : ''}</option>`).join('');
    if (quiet) return;
    if (!list.length) {
        toastMsg('No Spotify devices found — open the Spotify app somewhere first');
    } else {
        toastMsg(`Found ${list.length} Spotify device${list.length === 1 ? '' : 's'}`);
    }
}

/** Refresh the connection pill in every mounted settings panel. */
function renderSpotifyStatus() {
    document.querySelectorAll('#fm-sp-status').forEach((node) => {
        const connected = !!(spotifyModule && spotifyModule.isConnected());
        const error = spotifyModule && typeof spotifyModule.connectionError === 'function'
            ? spotifyModule.connectionError()
            : null;
        if (connected) {
            const ready = typeof spotifyModule.playerReady === 'function' && spotifyModule.playerReady();
            node.textContent = ready
                ? '\u2713 Connected — in-tab player ready'
                : '\u2713 Connected — in-tab player starts on first play';
            node.style.color = 'var(--fm-accent)';
        } else if (error) {
            node.textContent = `Connection failed: ${error}`;
        } else {
            node.textContent = 'Not connected yet.';
            node.style.color = '';
        }
    });
}

async function playSpotifySearchGuarded(query) {
    const reason = spotifyBlockedReason();
    if (reason) {
        guideSpotifySetup(reason);
        return false;
    }
    return playSpotifySearch(query);
}

async function playSpotifyTrack(track) {
    try {
        const module = await loadSpotify();
        return playTrackVia(() => module.playSearch(track.title), 'Spotify');
    } catch (error) {
        console.error('[fork-music] Spotify playback failed', error);
        toastMsg(`Spotify: ${error.message}`);
        return false;
    }
}

async function playSpotifySearch(query) {
    try {
        const module = await loadSpotify();
        if (!module.isConnected()) {
            guideSpotifySetup(spotifyBlockedReason() || 'not-connected');
            return false;
        }
        return playTrackVia(() => module.playSearch(query || remoteQuery(), { variety: true }), 'Spotify');
    } catch (error) {
        console.error('[fork-music] Spotify search failed', error);
        toastMsg(`Spotify: ${error.message}`);
        return false;
    }
}

/**
 * Shared guard for delegating playback to the Spotify module. Reports a useful
 * message when the account is not connected, and only silences local audio once the
 * target source has actually started.
 */
async function playTrackVia(run, label) {
    try {
        const started = await run();
        // Only silence the other surfaces AFTER the target actually started. The old
        // order killed local audio BEFORE the command ran, so a failed or hanging
        // Spotify attempt merely muted whatever was playing — "⏭ only pauses it".
        if (started) {
            await Engine.stop(220);
            stopYouTube();
        }
        return started;
    } catch (error) {
        if (/not connected|authentication|Premium/i.test(String(error.message))) {
            toastMsg(`${label} is not connected — open music settings and press Connect`);
        } else {
            toastMsg(`${label}: ${error.message}`);
        }
        return false;
    }
}

// ── Boot ────────────────────────────────────────────────────────────────────
let booted = false;

async function boot() {
    if (booted) return; // manifest hook AND jQuery ready can both fire — build once
    booted = true;
    ensureSettings();
    buildWidget();
    renderControls();
    renderNowPlaying();
    registerSlashCommands();
    injectSettingsIntoDrawer();
    pushMusicPrompt();

    // ST re-renders #extensions_settings when the drawer opens — re-inject.
    // Debounced: a document-wide observer fires constantly during streaming.
    let reinjectTimer = null;
    const drawerObserver = new MutationObserver(() => {
        if (reinjectTimer) return;
        reinjectTimer = setTimeout(() => { reinjectTimer = null; injectSettingsIntoDrawer(); }, 600);
    });
    drawerObserver.observe(document.documentElement, { childList: true, subtree: true });

    // React to replies: inline music directives + keep the prompt block fresh.
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
        const context = getContext();
        const message = context && context.chat && context.chat.length
            ? context.chat[context.chat.length - 1]
            : null;
        if (message && typeof message.mes === 'string') {
            parseMusicDirectives(message.mes);
        }
        pushMusicPrompt();
    });
    // A swipe REPLACES the last reply, so any directive in the visible text is now
    // different. Without re-parsing, a mood shift written into a regenerated reply
    // never reached the player.
    eventSource.on(event_types.MESSAGE_SWIPED, () => {
        const context = getContext();
        const message = context && context.chat && context.chat.length
            ? context.chat[context.chat.length - 1]
            : null;
        if (message && typeof message.mes === 'string') {
            parseMusicDirectives(message.mes);
        }
    });

    eventSource.on(event_types.USER_MESSAGE_RENDERED, () => pushMusicPrompt());
    eventSource.on(event_types.CHAT_CHANGED, () => pushMusicPrompt());

    await loadLibrary();
    if (settings().source === 'youtube') ensureYouTubeApi();

    installDeps();
    installReadySignal();
    installBridge();

    // One-line boot state so a console screenshot answers the usual questions:
    // is the extension's settings object populated, is a source configured, and
    // did the Spotify module load?
    console.log('[fork-music] boot', {
        settingsKeys: Object.keys(settings()).length,
        source: settings().source,
        clientIdLength: String(settings().spotifyClientId || '').length,
        hasSpotifyToken: !!(settings().spotifyToken && settings().spotifyToken.refresh_token),
        youtubeKeyLength: String(settings().youtubeApiKey || '').length,
        libraryTracks: S.library.length,
        moods: S.moods,
    });

    // Finish an OAuth round-trip if the server just bounced us back.
    await loadSpotify().then((module) => module.handleAuthCallback()).catch(() => { });
    if (settings().source === 'spotify') {
        setSource('spotify');
        renderSpotifyStatus();
        // The widget is built before the lazily-imported module resolves, so its status
        // line can still read "loading player…" forever — nothing re-rendered it.
        renderNowPlaying();
    }

    if (typeof resolveReady === 'function') resolveReady(true);
    console.log('[fork-music] ready', { source: settings().source, tracks: S.library.length, moods: S.moods.length });
}

export async function init() {
    await boot();
}

jQuery(async () => {
    await boot();
});
