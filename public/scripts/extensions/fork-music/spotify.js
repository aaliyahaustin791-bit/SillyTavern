// Fork Music — Spotify source (Authorization Code + PKCE, Web Playback SDK).
//
// Loaded lazily by index.js the first time the Spotify source is used, so
// users who never touch Spotify pay nothing for it.
//
// Auth flow:
//   1. connectSpotify() builds the authorize URL client-side with a PKCE
//      verifier; the verifier + client id + redirect uri ride in `state`.
//   2. Spotify redirects to /api/fork-music/spotify/callback (server route),
//      which exchanges the code and redirects back to /#spotify=1&payload=...
//   3. handleAuthCallback() picks the tokens out of the hash and stores them.
//
// Playback:
//   The Web Playback SDK registers this browser tab as a Spotify device named
//   "MobileTavern". Premium is required to control playback (Spotify rule, not
//   ours). On phones the SDK prefers the device's own Spotify app when the tab
//   is not a usable device.

let FM = null;
let sdkPromise = null;
let sdkPlayer = null;
let sdkDeviceId = null;
let progressTimer = null;
let authError = null;

const SCOPES = [
    'streaming',
    'user-read-email',
    'user-read-private',
    'user-read-playback-state',
    'user-modify-playback-state',
    'user-read-currently-playing',
].join(' ');

function fm() {
    if (!FM) {
        FM = window.__forkMusic;
    }
    return FM;
}

function cfg() {
    const state = fm() && typeof fm().getState === 'function' ? fm().getState() : {};
    return state;
}

function spotifySettings() {
    return window.__forkMusicDeps ? window.__forkMusicDeps.settings() : {};
}

function saveSettings() {
    if (window.__forkMusicDeps && typeof window.__forkMusicDeps.save === 'function') {
        window.__forkMusicDeps.save();
    }
}

function toast(message) {
    if (window.__forkMusicDeps && typeof window.__forkMusicDeps.toast === 'function') {
        window.__forkMusicDeps.toast(message);
        return;
    }
    console.log('[fork-music]', message);
}

function redirectUri() {
    // Spotify accepts ONLY https:// or the literal loopback 127.0.0.1 — `localhost`
    // is rejected outright, and the value must be byte-exact against the dashboard.
    // Pin it rather than trusting whatever host the page happens to be served from,
    // and warn in connectSpotify() when the page origin disagrees.
    const { protocol, hostname, port } = location;
    if (protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)) {
        return `http://127.0.0.1:${port || 80}/api/fork-music/spotify/callback`;
    }
    return `${location.origin}/api/fork-music/spotify/callback`;
}

function tokens() {
    const settings = spotifySettings();
    return (settings && settings.spotifyToken) || null;
}

function hasTokens() {
    const current = tokens();
    return !!(current && current.refresh_token);
}

// ── PKCE helpers ────────────────────────────────────────────────────────────
function randomVerifier() {
    const bytes = new Uint8Array(64);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function challengeFor(verifier) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const bytes = new Uint8Array(digest);
    let binary = '';
    bytes.forEach((b) => { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeState(verifier, clientId) {
    const payload = JSON.stringify({ v: verifier, c: clientId, r: redirectUri(), t: Date.now() });
    return btoa(unescape(encodeURIComponent(payload))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Token plumbing ──────────────────────────────────────────────────────────
async function postJson(url, body) {
    const response = await fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, window.__forkMusicDeps ? window.__forkMusicDeps.headers() : {}),
        body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    return data;
}

async function refreshTokens() {
    const settings = spotifySettings();
    const current = tokens();
    if (!current || !current.refresh_token || !settings.spotifyClientId) return null;
    if (current.access_token && current.expires_at && Date.now() < current.expires_at) {
        return current.access_token;
    }
    const fresh = await postJson('/api/fork-music/spotify/refresh', {
        refresh_token: current.refresh_token,
        client_id: settings.spotifyClientId,
    });
    settings.spotifyToken = fresh;
    saveSettings();
    return fresh.access_token;
}

/**
 * ⚠️ All Spotify API traffic goes through the FORK SERVER, never straight to
 * api.spotify.com. Some Android browsers (Kiwi on the test device) DNS-filter
 * api.spotify.com, so a direct browser call dies with ERR_NAME_NOT_RESOLVED while
 * the very same host resolves fine from the server. The proxy keeps the browser on
 * 127.0.0.1 and stays stateless: the access token rides along per request.
 */
async function spotifyApi(path, options = {}) {
    const token = await refreshTokens();
    if (!token) throw new Error('Spotify is not connected');
    const sessionHeaders = window.__forkMusicDeps && typeof window.__forkMusicDeps.headers === 'function'
        ? window.__forkMusicDeps.headers()
        : {};
    const response = await fetch(`/api/fork-music/spotify/api${path}`, Object.assign({}, options, {
        headers: Object.assign({
            'X-Spotify-Token': token,
            'Content-Type': 'application/json',
        }, sessionHeaders, options.headers || {}),
    }));
    if (response.status === 204) return null;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        // Two error shapes: Spotify's {error:{message|reason}}, and the fork proxy's
        // {error:"..."}. Handle both or the proxy's explanation is lost.
        let detail = data && data.error
            ? (typeof data.error === 'string'
                ? data.error
                : (data.error.message || data.error.reason || 'Spotify request failed'))
            : `HTTP ${response.status}`;
        // "Device not found" / "No active device" is the signature of a device that has
        // gone offline — by far the most common device-mode failure, and one the user can
        // actually fix. Translate it into an instruction rather than Spotify's terse text.
        if (response.status === 404 && /device not found|no active device/i.test(String(detail))) {
            detail = `"${deviceLabel() || 'that Spotify device'}" is offline — open the Spotify app `
                + 'and start playing something first, then tap play here';
        }
        const error = new Error(detail);
        error.status = response.status;
        throw error;
    }
    return data;
}

// ── OAuth ───────────────────────────────────────────────────────────────────
export async function connectSpotify() {
    const settings = spotifySettings();
    const clientId = String(settings.spotifyClientId || '').trim();
    if (!clientId) {
        toast('Paste your Spotify Client ID first, then Save');
        return false;
    }
    const verifier = randomVerifier();
    const challenge = await challengeFor(verifier);
    try { localStorage.setItem('forkmusic_pkce', verifier); } catch { /* private mode */ }

    // The redirect URI must be byte-exact in the Spotify dashboard. If this page is
    // not on 127.0.0.1, the round-trip will be rejected and "Connect" looks broken
    // with no explanation — say so before navigating away.
    if (location.hostname !== '127.0.0.1') {
        toast(`Spotify only accepts http://127.0.0.1:${location.port} — reopen this page there before connecting`);
    }

    const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri(),
        scope: SCOPES,
        code_challenge_method: 'S256',
        code_challenge: challenge,
        state: encodeState(verifier, clientId),
        show_dialog: 'true',
    });
    location.href = `https://accounts.spotify.com/authorize?${params.toString()}`;
    return true;
}

export function disconnectSpotify() {
    const settings = spotifySettings();
    settings.spotifyToken = null;
    lastOwnUri = null;
    ownHistory.length = 0;
    saveSettings();
    try { localStorage.removeItem('forkmusic_pkce'); } catch { /* noop */ }
    toast('Spotify disconnected');
}

/**
 * Called at boot: the server callback bounces back with
 * /#spotify=1&payload=<base64url tokens> or /#spotify_error=<message>.
 */
export function handleAuthCallback() {
    const hash = String(location.hash || '');
    if (!hash.includes('spotify')) return;

    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const payload = params.get('payload');
    const error = params.get('spotify_error');

    // Clear the fragment either way so a reload doesn't re-process it.
    history.replaceState(null, '', location.pathname + location.search);

    if (error) {
        authError = error;
        toast(`Spotify: ${error}`);
        return;
    }
    if (!payload) return;

    try {
        const decoded = decodeURIComponent(escape(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))));
        const parsed = JSON.parse(decoded);
        const settings = spotifySettings();
        settings.spotifyToken = parsed;
        if (!settings.source || settings.source === 'local') {
            settings.source = 'spotify';
        }
        saveSettings();
        authError = null;
        toast('Spotify connected');
        if (window.__forkMusicDeps && typeof window.__forkMusicDeps.onConnected === 'function') {
            window.__forkMusicDeps.onConnected();
        }
    } catch (decodeError) {
        console.error('[fork-music] Spotify token decode failed', decodeError);
        toast('Spotify connected, but the token could not be read');
    }
}

export function isConnected() {
    return hasTokens();
}

export function connectionError() {
    return authError;
}

/** Which Spotify devices could take over playback right now. */
export async function availableDevices() {
    try {
        const list = await devices();
        return list.map(d => ({ id: d.id, name: d.name, active: d.is_active, type: d.type }));
    } catch {
        return [];
    }
}

// ── Web Playback SDK ────────────────────────────────────────────────────────
function loadSdk() {
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise((resolve, reject) => {
        if (window.Spotify && window.Spotify.Player) return resolve(window.Spotify);
        window.onSpotifyWebPlaybackSDKReady = () => resolve(window.Spotify);
        const script = document.createElement('script');
        script.src = 'https://sdk.scdn.co/spotify-player.js';
        script.async = true;
        script.onerror = () => reject(new Error('Spotify playback SDK failed to load'));
        document.head.appendChild(script);
    });
    return sdkPromise;
}

async function ensurePlayer() {
    // ⚠️ `sdkPlayer` alone is NOT proof of a usable player. On mobile the SDK fires
    // `not_ready` (which nulls sdkDeviceId) whenever the tab is backgrounded, while
    // `sdkPlayer` stays non-null. Returning the stale player here meant the caller
    // then skipped the device transfer and sent playback to whatever device Spotify
    // had ACTIVE — the user's own Spotify app. Rebuild instead of trusting the cache.
    if (sdkPlayer && sdkDeviceId) return sdkPlayer;
    if (sdkPlayer && !sdkDeviceId) {
        try { sdkPlayer.disconnect(); } catch { /* noop */ }
        sdkPlayer = null;
    }
    const token = await refreshTokens();
    if (!token) throw new Error('Spotify is not connected');
    await loadSdk();

    sdkPlayer = await new Promise((resolve, reject) => {
        // ⚠️ `fail` was CALLED by the three error listeners below but defined NOWHERE.
        // Every SDK error therefore threw `ReferenceError: fail is not defined` inside
        // the SDK's own event dispatch — and, far worse, nothing ever called `reject`,
        // so this Promise NEVER SETTLED and `await ensurePlayer()` hung forever. Since
        // playTrackVia silenced local audio before calling in, every attempt just muted
        // whatever was playing: reported as "⏭ only pauses it".
        let settled = false;
        let guard = null;
        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            if (guard) clearTimeout(guard);
            fn(value);
        };
        const fail = (message) => {
            authError = message;
            console.error('[fork-music] Spotify player failed:', message);
            toast(message);
            // Only tear the player down if it never came up. A transient event on a
            // working session must not null it (that was the original comment's intent).
            if (!settled) {
                sdkPlayer = null;
                sdkDeviceId = null;
                settle(reject, new Error(message));
            }
        };
        // Nothing at all is delivered when the SDK cannot reach Spotify's playback
        // service (e.g. the browser's DNS blocks dealer.g2.spotify.com). Without this
        // timer the await would hang on that silent failure too.
        guard = setTimeout(() => fail(
            'Spotify in-tab player did not start in 20s — this browser cannot reach Spotify\'s playback service',
        ), 20000);

        const player = new window.Spotify.Player({
            name: 'MobileTavern',
            getOAuthToken: (callback) => { refreshTokens().then(callback).catch(() => callback(token)); },
            volume: Math.max(0, Math.min(1, (spotifySettings().volume || 70) / 100)),
        });

        player.addListener('ready', ({ device_id: deviceId }) => {
            sdkDeviceId = deviceId;
            authError = null;
            console.log('[fork-music] Spotify device ready', deviceId);
            settle(resolve, player);
        });
        player.addListener('not_ready', ({ device_id: deviceId }) => {
            console.warn('[fork-music] Spotify device went offline', deviceId);
            sdkDeviceId = null;
        });
        player.addListener('player_state_changed', (state) => {
            if (!state) return;
            const track = state.track_window && state.track_window.current_track;
            if (track) {
                window.__forkMusicDeps.setNowPlaying({
                    title: track.name,
                    channel: (track.artists || []).map(a => a.name).join(', '),
                    art: track.album && track.album.images && track.album.images.length ? track.album.images[0].url : '',
                    source: 'spotify',
                });
            }
            window.__forkMusicDeps.setPlaying(!state.paused);
        });
        // These were reject()-ing on a transient hiccup, which then made every
        // later call report "not connected". Report them, keep the player alive.
        player.addListener('initialization_error', ({ message }) => {
            console.error('[fork-music] Spotify init error:', message);
            fail(`in-app playback unavailable in this browser (${message || 'DRM unsupported'}). Open the Spotify app and press play instead.`);
        });
        player.addListener('authentication_error', ({ message }) => {
            console.error('[fork-music] Spotify auth error:', message);
            fail('Spotify rejected the session — tap Connect Spotify again.');
        });
        player.addListener('account_error', () => {
            console.error('[fork-music] Spotify account error: Premium required');
            fail('In-app playback needs Spotify Premium. Try opening the Spotify app on this phone and pressing play there.');
        });
        player.addListener('playback_error', ({ message }) => {
            console.warn('[fork-music] Spotify playback error:', message);
        });

        player.connect().then((ok) => {
            if (!ok) fail('Could not connect the Spotify player');
        }).catch((error) => fail(String((error && error.message) || error)));
    });
    startProgressPolling();
    return sdkPlayer;
}

function startProgressPolling() {
    if (progressTimer) return;
    progressTimer = setInterval(async () => {
        if (!sdkPlayer) return;
        try {
            const state = await sdkPlayer.getCurrentState();
            if (!state) return;
            const track = state.track_window && state.track_window.current_track;
            const duration = state.duration || (track ? 1 : 0);
            const progress = state.position || 0;
            window.__forkMusicDeps.setProgress(duration ? (progress / duration) * 100 : 0);
        } catch { /* transient */ }
    }, 1500);
}

/**
 * SDK path: we need an in-tab player so we have a device id to target.
 *
 * ⚠️ This used to TRANSFER playback to the SDK device and then re-read the device list
 * to confirm `is_active`, refusing with "device transfer did not take" when the re-read
 * disagreed. That refused playback on an entirely healthy SDK player — Spotify's device
 * list lags the transfer by a moment, so the immediate re-read still said `false` — and
 * the transfer is unnecessary anyway: passing `device_id` on the play call targets (and
 * so transfers to) that device, and **Spotify never falls back to another device when
 * `device_id` is supplied — it 404s instead.** "Always send a device_id" is therefore
 * the safety guarantee, and this check only answers "do we have one to send?".
 */
function ensureOurDevice() {
    // `authError` also disqualifies it: when the dealer connection drops (the Kiwi DNS
    // block) the device id lingers but Spotify has already forgotten the device, so a
    // command aimed at it is a guaranteed 404. Refuse here and let the caller say why.
    if (!sdkDeviceId || authError) {
        console.warn('[fork-music] in-tab Spotify player unavailable — refusing to control any other device.',
            { hasDeviceId: !!sdkDeviceId, authError: authError || null });
        return false;
    }
    return true;
}

// ── Playback target: a real device (preferred here) vs the in-tab SDK player ──
// When the browser cannot run the Web Playback SDK — Kiwi DNS-blocks
// dealer.g2.spotify.com — playback is routed to a Spotify device the user picks.
// Every playback command then carries ?device_id=, which is ALSO what stops commands
// from leaking to "whatever happens to be active" (the original hijack).
function deviceIdOrNull() {
    const id = spotifySettings().spotifyDeviceId;
    return id && String(id).trim() ? String(id).trim() : null;
}

export function isDeviceMode() {
    return !!deviceIdOrNull();
}

export function deviceLabel() {
    return String(spotifySettings().spotifyDeviceName || '').trim()
        || (deviceIdOrNull() ? 'chosen device' : '');
}

/**
 * The device every playback command is aimed at: the user's chosen device when there is
 * one, otherwise the in-tab SDK player's device.
 *
 * ⚠️ ALWAYS include this in a command. Supplying `device_id` is what stops a command from
 * landing on whatever device happens to be active (the original hijack) — Spotify answers
 * 404 for an unknown id rather than silently using a different device, so this is the
 * confinement guarantee. `null` here means we have no target and must refuse.
 */
function targetDeviceId() {
    return deviceIdOrNull() || sdkDeviceId || null;
}

/** Append ?device_id= so a command targets OUR device explicitly. */
function withDevice(path) {
    const id = targetDeviceId();
    if (!id) return path;
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}device_id=${encodeURIComponent(id)}`;
}

export function setDevice(id, name) {
    const settings = spotifySettings();
    settings.spotifyDeviceId = String(id || '').trim();
    settings.spotifyDeviceName = String(name || '').trim();
    // A different device means whatever we thought we owned is irrelevant.
    lastOwnUri = null;
    ownHistory.length = 0;
    saveSettings();
}

/**
 * Confirm we have somewhere to play. This only answers "do we have a target to aim at?" —
 * it deliberately does NOT check that the target is currently online. Confinement comes
 * from addressing the command at a specific device, not from a pre-flight read.
 */
async function ensureTarget() {
    // Device mode needs only a CONFIGURED device — not a confirmed-online one.
    //
    // ⚠️ This used to pre-check `GET /me/player/devices` and refuse when the chosen device
    // was absent. That refused constantly: a phone's Spotify app leaves the device list as
    // soon as it is backgrounded, which is precisely what happens when the user switches
    // back to the browser to press play (observed: `online: Array(0)` with the device still
    // selected). The check was also unnecessary, for the same reason the SDK transfer was:
    // a command carrying `device_id` can only ever affect that device. If it is gone,
    // Spotify answers 404 "Device not found" and nothing else is touched — so let the API's
    // own answer be the report instead of refusing on a stale list read.
    if (deviceIdOrNull()) return true;
    return ensureOurDevice();
}

// ── Playback ────────────────────────────────────────────────────────────────
const recentUris = [];

// The track the FORK last started, and the tracks it started before that. Needed to tell
// "the device is playing our pick" from "the device is playing whatever the user had on in
// the Spotify app" — the difference between a transport that works and one that only ever
// served the user their own Liked Songs.
let lastOwnUri = null;
const ownHistory = [];   // { uri, title, channel, art }

/** Record a track as ours. Called only from playUri() on a successful start. */
function rememberOwn(uri, meta) {
    if (!uri) return;
    lastOwnUri = uri;
    const top = ownHistory[ownHistory.length - 1];
    if (!top || top.uri !== uri) {
        ownHistory.push({
            uri,
            title: meta.title || 'Spotify',
            channel: meta.channel || '',
            art: meta.art || '',
        });
        while (ownHistory.length > 20) ownHistory.shift();
    }
}

// ⚠️ Spotify TIGHTENED /v1/search: the default limit dropped to 5, and anything
// above 10 is rejected with 400 "Invalid limit" (measured 2026-10-02: limit=10 -> 200,
// limit=11 -> 400, limit=20 -> 400, limit=50 -> 400). The previous limit=20 failed
// every single search and surfaced in the UI as "Spotify: Invalid limit".
const SEARCH_LIMIT = 10;

export async function searchTrack(query, { variety = false } = {}) {
    const encoded = encodeURIComponent(query);
    let data;
    try {
        data = await spotifyApi(`/search?type=track&limit=${SEARCH_LIMIT}&q=${encoded}`);
    } catch (error) {
        // If a future change moves the ceiling again, retry without the parameter
        // rather than failing the whole search.
        if (!/invalid limit/i.test(String(error.message))) throw error;
        console.warn(`[fork-music] Spotify rejected limit=${SEARCH_LIMIT} — retrying without a limit`);
        data = await spotifyApi(`/search?type=track&q=${encoded}`);
    }
    const items = (data && data.tracks && data.tracks.items) || [];
    if (!items.length) return null;
    // Spotify returns a STABLE top-20 for any given query, so a mood query always
    // resolved to the same first hit — reported as "stuck on the same song for every
    // chat". For a vibe query, prefer the highest result we have not just played.
    const item = (variety && items.find(i => !recentUris.includes(i.uri))) || items[0];
    recentUris.push(item.uri);
    while (recentUris.length > 8) recentUris.shift();
    return {
        uri: item.uri,
        title: item.name,
        channel: (item.artists || []).map(a => a.name).join(', '),
        art: item.album && item.album.images && item.album.images.length ? item.album.images[0].url : '',
    };
}

export async function playUri(uri, meta = {}) {
    const deviceMode = !!deviceIdOrNull();
    // One-line state dump so a console screenshot answers every question at once:
    // which target mode is active, and can we actually reach it?
    console.log('[fork-music] spotify play attempt', {
        mode: deviceMode ? 'device' : 'in-tab-sdk',
        device: deviceMode ? deviceLabel() : null,
        hasTokens: hasTokens(),
        sdkPlayer: !!sdkPlayer,
        sdkDeviceId: sdkDeviceId || null,
        playerReady: playerReady(),
        uri: uri || '(resume)',
    });
    // Only build the SDK player when it IS the chosen target. In device mode the SDK
    // is deliberately unused — on this browser it cannot initialise at all, and
    // ensurePlayer() would just fail (or hang) before we ever reached the device.
    if (!deviceMode) await ensurePlayer();
    if (!(await ensureTarget())) {
        // Refuse rather than fall through: an unconfined play command lands on the
        // user's own Spotify app and takes over their real session.
        throw new Error(deviceMode
            ? `the Spotify device "${deviceLabel()}" is not available`
            : (authError
                ? 'this browser blocked Spotify\'s in-tab player — pick a device in Music settings'
                : 'in-tab player is not active — not taking over your other Spotify devices'));
    }
    // `uri` falsy means "resume" — safe now, because the target is confirmed.
    const body = uri ? { uris: [uri] } : undefined;
    await spotifyApi(withDevice('/me/player/play'), { method: 'PUT', body: body ? JSON.stringify(body) : undefined });
    window.__forkMusicDeps.setNowPlaying({
        title: meta.title || 'Spotify',
        channel: meta.channel || '',
        art: meta.art || '',
        source: 'spotify',
    });
    window.__forkMusicDeps.setPlaying(true);
    window.__forkMusicDeps.toast(`♪ ${meta.title || 'Spotify'}`);
    rememberOwn(uri, meta);
    return true;
}

export async function playSearch(query, opts = {}) {
    const track = await searchTrack(query, opts);
    if (!track) {
        toast(`Spotify has nothing for "${query}"`);
        return false;
    }
    return playUri(track.uri, track);
}

export async function playTrackObject(track) {
    // Tracks chosen from the ✦ Music DJ can be either a library title or a
    // free-text description; both go through Spotify search.
    return playSearch(track && (track.title || track.query) ? (track.title || track.query) : 'music');
}

/**
 * True once the Web Playback SDK player exists in this page session. Until the
 * DJ card, a [music:] directive or a mood chip has built it, `toggle()` has
 * nothing to toggle — see the cold-start handling in index.js.
 */
export function hasPlayer() {
    return !!sdkPlayer;
}

/**
 * True when a playback command can actually be delivered: either a device is
 * configured (device mode) or the in-tab player exists AND owns the active device.
 */
export function playerReady() {
    if (deviceIdOrNull()) return true;
    // A recorded SDK failure means the in-tab player is NOT usable even when a device id
    // lingers from before the connection dropped — the dealer websocket is gone, so
    // Spotify will 404 that device. Without this check the status line claimed
    // "connected — press play" over a player that had already died, which is how the
    // user ended up pressing ▶ on something that could never work.
    if (authError) return false;
    return !!(sdkPlayer && sdkDeviceId);
}

export async function toggle() {
    const target = targetDeviceId();
    if (!target) return false;   // no device yet → caller starts music
    const state = await spotifyApi(withDevice('/me/player')).catch(() => null);
    const item = state && state.item;
    const currentId = state && state.device ? state.device.id : null;
    if (!item || !state.item || currentId !== target) return false;
    // ⚠️ Only pause/resume a track the FORK started. If the device is playing something the
    // user began in the Spotify app — typically their Liked Songs — resuming it is what made
    // ▶ "only ever play my liked playlist". Returning false makes the caller start one of our
    // own mood-matched picks instead, which replaces the context on the device.
    if (!lastOwnUri || item.uri !== lastOwnUri) {
        console.log('[fork-music] device is playing something we did not start — taking over with our own pick',
            { theirs: item.uri, ours: lastOwnUri });
        return false;
    }
    const playing = !!state.is_playing;
    await spotifyApi(withDevice(playing ? '/me/player/pause' : '/me/player/play'), { method: 'PUT' })
        .catch(() => null);
    window.__forkMusicDeps.setPlaying(!playing);
    return true;
}

// ⚠️ Every function below is a Spotify Web API playback command. With no `device_id`
// they act on whatever device is ACTIVE — the user's own Spotify app when the in-tab
// player is not running. So each one refuses unless we can prove the target: the
// configured device in device mode, otherwise the in-tab player owning the active one.
export async function pause() {
    if (!(await ensureTarget())) return;
    await spotifyApi(withDevice('/me/player/pause'), { method: 'PUT' }).catch(() => null);
    window.__forkMusicDeps.setPlaying(false);
}

export async function resume() {
    if (!(await ensureTarget())) throw new Error('no usable Spotify playback target');
    await spotifyApi(withDevice('/me/player/play'), { method: 'PUT' }).catch(() => null);
    window.__forkMusicDeps.setPlaying(true);
}

/**
 * ⚠️ There is deliberately no `next()` any more. `POST /me/player/next` walks whatever
 * context the DEVICE is in — so when the user had their Liked Songs playing in the Spotify
 * app, ⏭ just served them more of their own playlist. Skipping is now the fork's own
 * behaviour: index.js calls playSpotifySearch() for a fresh mood-matched track, which also
 * replaces the device's context with ours.
 */

/**
 * Step back through the tracks the FORK started. Returns false when there is nothing to go
 * back to, so the caller can pick a fresh track instead of failing.
 */
export async function replayPrevious() {
    if (ownHistory.length < 2) return false;
    ownHistory.pop();                                  // discard the current entry
    const earlier = ownHistory[ownHistory.length - 1];
    await playUri(earlier.uri, earlier);               // playUri won't re-push it
    return true;
}

export async function setVolume(percent) {
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    // In device mode the slider controls the TARGET device's volume, so it finally
    // does something useful instead of only driving a tab player that never starts.
    if (deviceIdOrNull()) {
        await spotifyApi(withDevice(`/me/player/volume?volume_percent=${value}`), { method: 'PUT' })
            .catch(() => null);
        return;
    }
    if (sdkPlayer) {
        await sdkPlayer.setVolume(Math.max(0, Math.min(1, value / 100))).catch(() => null);
    }
}

export async function stop() {
    if (deviceIdOrNull()) {
        // Only ever pause the device we were told to use — never another one.
        if (await ensureTarget().catch(() => false)) {
            await spotifyApi(withDevice('/me/player/pause'), { method: 'PUT' }).catch(() => null);
        }
        window.__forkMusicDeps.setPlaying(false);
        return;
    }
    if (sdkPlayer) {
        await sdkPlayer.pause().catch(() => null);
    }
    window.__forkMusicDeps.setPlaying(false);
}

export async function devices() {
    const data = await spotifyApi('/me/player/devices');
    return (data && data.devices) || [];
}
