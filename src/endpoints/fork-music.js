// FORK: fork-music server endpoint.
// Serves the local music library for the fork-music extension:
//   GET    /api/fork-music/library       — recursive scan of <user>/music with mood tags
//   POST   /api/fork-music/upload        — multipart upload into a subfolder
//   POST   /api/fork-music/delete        — delete a track
//   POST   /api/fork-music/meta          — save per-track title/mood overrides
//   GET    /api/fork-music/file/*        — stream a track (Range-aware for seeking)
//
// Library layout (folder = mood tag, so the DJ can filter by mood):
//   data/default-user/music/<mood>/<...>/track.mp3
// A file directly in the root gets mood "general".

import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import multer from 'multer';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

export const router = express.Router();

const MUSIC_DIRNAME = 'music';
const META_FILENAME = '_music-meta.json';
const AUDIO_EXTENSIONS = ['.mp3', '.ogg', '.oga', '.wav', '.flac', '.m4a', '.aac', '.weba', '.webm', '.opus'];

// Audio uploads are far bigger than ST's avatar multer (which only accepts the
// field name 'avatar'), so the music route gets its own instance in memory.
// 200 MB ceiling — a single FLAC or a long DJ set.
const audioUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024, files: 1 },
});

/** Absolute path of the user's music library root. */
function musicRoot(request) {
    return path.join(request.user.directories.root, MUSIC_DIRNAME);
}

/** Sidecar metadata: { "<relative path>": { title?, mood? } } */
function readMeta(root) {
    try {
        const raw = fs.readFileSync(path.join(root, META_FILENAME), 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function writeMeta(root, meta) {
    fs.mkdirSync(root, { recursive: true });
    writeFileAtomicSync(path.join(root, META_FILENAME), JSON.stringify(meta, null, 2), 'utf8');
}

function humanize(basename) {
    return basename
        .replace(/\.[^.]+$/, '')
        .replace(/^\s*\d+\s*[-._)]\s*/, '')
        .replace(/[_]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim() || basename;
}

/**
 * Reject any path that escapes the music root.
 * @returns {string|null} absolute path, or null when unsafe
 */
function safeJoin(root, relative) {
    if (typeof relative !== 'string' || !relative) return null;
    const normalized = path.normalize(relative).replace(/^([/\\])+/, '');
    if (normalized.split(/[/\\]/).includes('..')) return null;
    const absolute = path.resolve(root, normalized);
    const rootResolved = path.resolve(root);
    if (absolute !== rootResolved && !absolute.startsWith(rootResolved + path.sep)) return null;
    return absolute;
}

function isAudio(file) {
    return AUDIO_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

/** Recursively collect audio files, skipping the metadata sidecar. */
function walk(dir, root, out = []) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(absolute, root, out);
        } else if (entry.isFile() && isAudio(entry.name) && entry.name !== META_FILENAME) {
            out.push(absolute);
        }
    }
    return out;
}

/** Derive the mood from the first path segment below the library root. */
function moodFor(absolutePath, root) {
    const relative = path.relative(root, absolutePath);
    const segments = relative.split(path.sep);
    if (segments.length > 1) {
        return segments[0].toLowerCase();
    }
    return 'general';
}

router.get('/library', function (request, response) {
    try {
        const root = musicRoot(request);
        if (!fs.existsSync(root)) {
            fs.mkdirSync(root, { recursive: true });
        }
        const meta = readMeta(root);
        const files = walk(root, root);
        const tracks = files.map((absolute) => {
            const relative = path.relative(root, absolute).split(path.sep).join('/');
            const override = meta[relative] || {};
            const stat = fs.statSync(absolute);
            return {
                id: relative,
                path: relative,
                title: override.title || humanize(path.basename(absolute)),
                mood: (override.mood || moodFor(absolute, root)).toLowerCase(),
                folder: path.dirname(relative) === '.' ? '' : path.dirname(relative).split(path.sep).join('/'),
                size: stat.size,
                addedAt: stat.mtimeMs,
            };
        }).sort((a, b) => a.path.localeCompare(b.path));
        const moods = [...new Set(tracks.map(t => t.mood))].sort();
        return response.send({ root, tracks, moods, count: tracks.length });
    } catch (error) {
        console.error('[fork-music] library scan failed', error);
        return response.status(500).send({ error: 'Library scan failed' });
    }
});

router.post('/upload', audioUpload.single('audio'), function (request, response) {
    const uploaded = request.file;
    if (!uploaded) {
        return response.status(400).send({ error: 'No file uploaded' });
    }
    const root = musicRoot(request);
    const folder = sanitize(String(request.body?.folder || '').trim().replace(/[/\\]+/g, '-'));
    const original = sanitize(path.basename(uploaded.originalname || 'track.mp3'));
    const name = original || `track-${Date.now()}.mp3`;

    try {
        if (!isAudio(name)) {
            return response.status(400).send({ error: `Unsupported file type. Allowed: ${AUDIO_EXTENSIONS.join(', ')}` });
        }
        const targetDir = folder ? path.join(root, folder) : root;
        fs.mkdirSync(targetDir, { recursive: true });
        const destination = path.join(targetDir, name);
        fs.writeFileSync(destination, uploaded.buffer);
        const relative = path.relative(root, destination).split(path.sep).join('/');
        return response.send({ ok: true, path: relative, title: humanize(name), mood: folder.toLowerCase() || 'general' });
    } catch (error) {
        console.error('[fork-music] upload failed', error);
        return response.status(500).send({ error: 'Upload failed' });
    }
});

router.post('/delete', function (request, response) {
    const root = musicRoot(request);
    const absolute = safeJoin(root, String(request.body?.path || ''));
    if (!absolute || !fs.existsSync(absolute) || !isAudio(absolute)) {
        return response.status(404).send({ error: 'Track not found' });
    }
    try {
        fs.rmSync(absolute, { force: true });
        const meta = readMeta(root);
        const relative = path.relative(root, absolute).split(path.sep).join('/');
        if (meta[relative]) {
            delete meta[relative];
            writeMeta(root, meta);
        }
        return response.send({ ok: true });
    } catch (error) {
        console.error('[fork-music] delete failed', error);
        return response.status(500).send({ error: 'Delete failed' });
    }
});

router.post('/meta', function (request, response) {
    const root = musicRoot(request);
    const absolute = safeJoin(root, String(request.body?.path || ''));
    if (!absolute || !fs.existsSync(absolute)) {
        return response.status(404).send({ error: 'Track not found' });
    }
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    const meta = readMeta(root);
    const entry = meta[relative] || {};
    const title = request.body?.title;
    const mood = request.body?.mood;
    if (typeof title === 'string') {
        entry.title = title.trim().slice(0, 200);
    }
    if (typeof mood === 'string') {
        entry.mood = mood.trim().toLowerCase().slice(0, 60) || 'general';
    }
    meta[relative] = entry;
    writeMeta(root, meta);
    return response.send({ ok: true });
});

// Express 5 dropped the `*path` wildcard for a named-only form, so match the
// remainder with a regex and read it back from params[0].
router.get(/^\/file\/(.*)$/, function (request, response) {
    const root = musicRoot(request);
    const requested = request.params[0];
    const absolute = safeJoin(root, decodeURIComponent(requested || ''));
    if (!absolute || !fs.existsSync(absolute) || !isAudio(absolute)) {
        return response.status(404).send({ error: 'Track not found' });
    }

    const stat = fs.statSync(absolute);
    const total = stat.size;
    const range = request.headers.range;
    const contentType = contentTypeFor(absolute);

    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', contentType);

    if (!range) {
        response.setHeader('Content-Length', total);
        return fs.createReadStream(absolute).pipe(response);
    }

    // Range-aware streaming so the audio element can seek within long tracks.
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    let start = match && match[1] ? parseInt(match[1], 10) : 0;
    let end = match && match[2] ? parseInt(match[2], 10) : total - 1;
    if (Number.isNaN(start) || start < 0) start = 0;
    if (Number.isNaN(end) || end >= total) end = total - 1;
    if (start > end) {
        response.status(416).setHeader('Content-Range', `bytes */${total}`);
        return response.end();
    }

    response.status(206);
    response.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    response.setHeader('Content-Length', end - start + 1);
    return fs.createReadStream(absolute, { start, end }).pipe(response);
});

function contentTypeFor(absolute) {
    switch (path.extname(absolute).toLowerCase()) {
        case '.mp3': return 'audio/mpeg';
        case '.ogg':
        case '.oga':
        case '.opus': return 'audio/ogg';
        case '.wav': return 'audio/wav';
        case '.flac': return 'audio/flac';
        case '.m4a': return 'audio/mp4';
        case '.aac': return 'audio/aac';
        case '.weba':
        case '.webm': return 'audio/webm';
        default: return 'application/octet-stream';
    }
}


// ── Spotify (Authorization Code + PKCE, no client secret) ───────────────────
// The browser builds the authorize URL and holds the PKCE verifier; these routes
// only exchange the returned code for tokens (and refresh them). Nothing
// secret is ever stored server-side, which is what PKCE is for.
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_ACCOUNTS = 'https://accounts.spotify.com';
const ART_HOSTS = new Set([
    'i.scdn.co',
    'mosaic.scdn.co',
    'image-cdn-ak.spotifycdn.com',
    'image-cdn-fa.spotifycdn.com',
    'lineup-images.scdn.co',
    'daily-mix.scdn.co',
    'thisis-images.scdn.co',
]);
const ART_FALLBACK_MIME = 'image/jpeg';

async function spotifyTokenRequest(params) {
    const response = await fetch(SPOTIFY_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
    });
    const text = await response.text();
    let payload = null;
    try {
        payload = JSON.parse(text);
    } catch {
        payload = null;
    }
    if (!response.ok) {
        const detail = payload && (payload.error_description || payload.error) ? (payload.error_description || payload.error) : text.slice(0, 300);
        const error = new Error(detail || `Spotify token request failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return payload || {};
}

function normalizeTokenPayload(payload, previous = {}) {
    const expiresIn = Number(payload.expires_in) || 3600;
    return {
        access_token: payload.access_token,
        refresh_token: payload.refresh_token || previous.refresh_token || null,
        scope: payload.scope || previous.scope || '',
        token_type: payload.token_type || 'Bearer',
        expires_in: expiresIn,
        // Absolute timestamp so the client can refresh before expiry.
        expires_at: Date.now() + (expiresIn * 1000) - 30000,
    };
}

router.post('/spotify/token', async function (request, response) {
    const { code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: clientId } = request.body || {};
    if (!code || !codeVerifier || !redirectUri || !clientId) {
        return response.status(400).send({ error: 'code, code_verifier, redirect_uri and client_id are all required' });
    }
    try {
        const payload = await spotifyTokenRequest({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: codeVerifier,
        });
        return response.send(normalizeTokenPayload(payload));
    } catch (error) {
        console.error('[fork-music] Spotify code exchange failed:', error.message);
        return response.status(error.status || 500).send({ error: error.message });
    }
});

router.post('/spotify/refresh', async function (request, response) {
    const { refresh_token: refreshToken, client_id: clientId } = request.body || {};
    if (!refreshToken || !clientId) {
        return response.status(400).send({ error: 'refresh_token and client_id are required' });
    }
    try {
        const payload = await spotifyTokenRequest({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId,
        });
        return response.send(normalizeTokenPayload(payload, { refresh_token: refreshToken }));
    } catch (error) {
        console.error('[fork-music] Spotify refresh failed:', error.message);
        return response.status(error.status || 500).send({ error: error.message });
    }
});

/**
 * Spotify redirect target. Exchanges ?code for tokens, then redirects back into
 * the app with the token bundle in the URL fragment, so the tokens never land
 * in a server log. Renders a plain HTML page if anything goes wrong.
 */
router.get('/spotify/callback', async function (request, response) {
    const { code, error: authError, state } = request.query || {};
    response.setHeader('Cache-Control', 'no-store');

    if (authError || !code) {
        return response.status(400).send(callbackPage('Spotify did not authorise the app', String(authError || 'No code returned')));
    }

    // PKCE verifier + client id travel in `state`, base64url encoded, so the
    // callback is stateless and needs nothing stored server-side.
    let parsed = null;
    try {
        parsed = JSON.parse(Buffer.from(String(state || ''), 'base64url').toString('utf8'));
    } catch {
        parsed = null;
    }
    if (!parsed || !parsed.v || !parsed.c || !parsed.r) {
        return response.status(400).send(callbackPage('Missing PKCE data', 'The state parameter was not a valid fork-music handoff.'));
    }

    try {
        const payload = await spotifyTokenRequest({
            grant_type: 'authorization_code',
            code: String(code),
            redirect_uri: String(parsed.r),
            client_id: String(parsed.c),
            code_verifier: String(parsed.v),
        });
        const tokens = normalizeTokenPayload(payload);
        const fragment = `#spotify=1&payload=${encodeURIComponent(Buffer.from(JSON.stringify(tokens)).toString('base64url'))}`;
        return response.redirect(303, `/${fragment}`);
    } catch (error) {
        console.error('[fork-music] Spotify callback exchange failed:', error.message);
        return response.status(400).send(callbackPage('Token exchange failed', error.message));
    }
});

function callbackPage(title, detail) {
    const safeTitle = String(title).replace(/[<>&]/g, '');
    const safeDetail = String(detail).replace(/[<>&]/g, '');
    return `<!doctype html><meta charset="utf-8"><title>${safeTitle}</title>
<style>body{background:#121214;color:#eee;font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0}
div{max-width:32rem;padding:24px;border:1px solid #333;border-radius:14px}h1{font-size:18px;margin:0 0 8px}
code{background:#000;padding:2px 4px;border-radius:4px}</style>
<div><h1>${safeTitle}</h1><p>${safeDetail}</p>
<p>Close this tab and try <code>Connect Spotify</code> again from the Fork Music settings.</p></div>`;
}

/**
 * Album art proxy. Spotify's CDN does not send CORS headers, so the browser
 * cannot read the image bytes directly; stream them from the same origin.
 * Only a fixed allowlist of Spotify hosts is reachable (SSRF guard).
 */
router.get('/img', async function (request, response) {
    const target = String(request.query.url || '');
    let parsed = null;
    try {
        parsed = new URL(target);
    } catch {
        return response.status(400).send({ error: 'Invalid image url' });
    }
    if (parsed.protocol !== 'https:' || !ART_HOSTS.has(parsed.hostname)) {
        return response.status(403).send({ error: 'Host not allowed' });
    }
    try {
        const upstream = await fetch(parsed.toString());
        if (!upstream.ok || !upstream.body) {
            return response.status(502).send({ error: `Art fetch failed (${upstream.status})` });
        }
        response.setHeader('Content-Type', upstream.headers.get('content-type') || ART_FALLBACK_MIME);
        response.setHeader('Cache-Control', 'public, max-age=3600');
        const buffer = Buffer.from(await upstream.arrayBuffer());
        return response.send(buffer);
    } catch (error) {
        console.error('[fork-music] art proxy failed:', error.message);
        return response.status(502).send({ error: 'Art fetch failed' });
    }
});


// ── Spotify Web API proxy (server-side) ─────────────────────────────────────
// WHY THIS EXISTS: some Android browsers DNS-FILTER api.spotify.com. On the test
// device (Kiwi) every client-side Spotify call died with ERR_NAME_NOT_RESOLVED —
// api.spotify.com, apresolve.spotify.com and dealer.g2.spotify.com — while the very
// same hosts resolve fine from this server. Proxying keeps the browser talking only
// to 127.0.0.1, so search and transport work even when the browser cannot resolve
// Spotify at all. (The Web Playback SDK cannot be saved this way: it needs its own
// websocket to dealer.g2.spotify.com. Route playback to a real device instead.)
//
// The access token is passed per-request in X-Spotify-Token so the server stays
// stateless and stores no secrets. It is never logged.
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_API_TIMEOUT_MS = 15000;

// Method+path allowlist. Without it this would be an open proxy that any page on
// localhost could use to reach arbitrary Spotify endpoints on the user's account.
const SPOTIFY_ALLOWED = [
    { method: 'GET', re: /^\/me$/ },
    { method: 'GET', re: /^\/me\/player$/ },
    { method: 'GET', re: /^\/me\/player\/devices$/ },
    { method: 'GET', re: /^\/me\/player\/currently-playing$/ },
    { method: 'GET', re: /^\/search$/ },
    { method: 'PUT', re: /^\/me\/player$/ },
    { method: 'PUT', re: /^\/me\/player\/play$/ },
    { method: 'PUT', re: /^\/me\/player\/pause$/ },
    { method: 'PUT', re: /^\/me\/player\/volume$/ },
    { method: 'POST', re: /^\/me\/player\/next$/ },
    { method: 'POST', re: /^\/me\/player\/previous$/ },
];

router.all(/^\/spotify\/api\/(.*)$/, async function (request, response) {
    const token = String(request.get('X-Spotify-Token') || '').trim();
    if (!token) {
        return response.status(400).send({ error: 'X-Spotify-Token header is required' });
    }

    const method = request.method.toUpperCase();
    const upstreamPath = `/${request.params[0]}`;
    if (!SPOTIFY_ALLOWED.some((rule) => rule.method === method && rule.re.test(upstreamPath))) {
        return response.status(403).send({ error: `Not allowed: ${method} ${upstreamPath}` });
    }

    // Query string passes through untouched, so `device_id` targeting works. Built
    // explicitly: express's ParsedQs can hold arrays/objects, which URLSearchParams
    // would happily stringify as "[object Object]".
    const query = Object.entries(request.query || {})
        .map(([key, value]) => {
            const flat = Array.isArray(value) ? value[0] : value;
            if (flat === undefined || flat === null || flat === '') return null;
            return `${encodeURIComponent(key)}=${encodeURIComponent(String(flat))}`;
        })
        .filter(Boolean)
        .join('&');
    const url = `${SPOTIFY_API_BASE}${upstreamPath}${query ? `?${query}` : ''}`;

    const init = { method, headers: { Authorization: `Bearer ${token}` } };
    if (method !== 'GET' && request.body && Object.keys(request.body).length) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(request.body);
    }

    try {
        const upstream = await fetchWithTimeout(url, init, SPOTIFY_API_TIMEOUT_MS);
        // 204 (nothing playing / nothing to return) must stay a 204, not an empty 200.
        if (upstream.status === 204) {
            return response.status(204).end();
        }
        const text = await upstream.text();
        response.status(upstream.status);
        response.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
        return response.send(text);
    } catch (error) {
        console.error('[fork-music] spotify proxy failed:', error.message);
        return response.status(502).send({ error: `Spotify API unreachable from the server: ${error.message}` });
    }
});


// ── Keyless YouTube search (server-side, no API key) ────────────────────────
// Public Piped instances are flaky and CORS-blocked for browsers, so the fork
// proxies them. Any instance that errors, stalls or returns junk is skipped.
// Verified alive 2026-09-13 by probing ten public instances: the other eight
// returned 502 / 526 / a broken cert / HTML instead of JSON. Keep the working
// two first; dead ones stay as last-resort fallbacks in case they recover.
const PIPED_INSTANCES = [
    'https://api.piped.private.coffee',
    'https://pipedapi.ducks.party',
    'https://pipedapi.adminforge.de',
    'https://pipedapi.kavin.rocks',
];
const PIPED_TIMEOUT_MS = 9000;
const EMBED_CHECK_TIMEOUT_MS = 4000;
const EMBED_CHECK_LIMIT = 5;   // how many candidates to verify before giving up

function videoIdFromUrl(url) {
    if (typeof url !== 'string') return null;
    const match = /[?&]v=([\w-]{11})/.exec(url);
    if (match) return match[1];
    const short = /\/shorts\/([\w-]{11})/.exec(url);
    return short ? short[1] : null;
}

/** Fetch with a hard timeout so one dead instance cannot stall the request. */
async function fetchWithTimeout(url, options = {}, timeoutMs = PIPED_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, Object.assign({ signal: controller.signal }, options));
    } finally {
        clearTimeout(timer);
    }
}

/** Ask one Piped instance for candidates. Throws on any problem. */
async function pipedSearch(instance, query) {
    const url = `${instance}/search?q=${encodeURIComponent(query)}&filter=music_songs`;
    const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const items = Array.isArray(data.items) ? data.items : [];
    return items
        .map((item) => {
            const id = videoIdFromUrl(item && item.url);
            if (!id) return null;
            return {
                id,
                title: String(item.title || '').slice(0, 200) || 'YouTube',
                channel: String(item.uploaderName || '').slice(0, 120),
            };
        })
        .filter(Boolean);
}

/** oEmbed only answers for videos that are actually playable embedded. */
async function isEmbeddable(videoId) {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    try {
        const response = await fetchWithTimeout(url, {}, EMBED_CHECK_TIMEOUT_MS);
        return response.ok;
    } catch {
        return false;
    }
}

router.get('/yt/search', async function (request, response) {
    const query = String(request.query.q || '').trim();
    if (!query) {
        return response.status(400).send({ error: 'q is required' });
    }

    const collected = [];
    const seen = new Set();
    const errors = [];

    for (const instance of PIPED_INSTANCES) {
        if (collected.length >= EMBED_CHECK_LIMIT) break;
        try {
            const results = await pipedSearch(instance, query);
            for (const result of results) {
                if (seen.has(result.id)) continue;
                seen.add(result.id);
                collected.push(result);
                if (collected.length >= EMBED_CHECK_LIMIT) break;
            }
        } catch (error) {
            errors.push(`${new URL(instance).hostname}: ${error.message}`);
        }
    }

    if (!collected.length) {
        console.error('[fork-music] all Piped instances failed:', errors.join(' | '));
        return response.status(502).send({
            error: 'YouTube search is unavailable right now',
            detail: errors,
        });
    }

    // Verify embeddability so the caller rarely hits YouTube error 150.
    // Checks run in PARALLEL: sequentially, five 4s timeouts could add 20s to a
    // search (observed 8.6s on a bad query). Results are zipped back so the
    // original relevance order still decides the winner.
    const checks = await Promise.all(collected.map(candidate => isEmbeddable(candidate.id)));
    const playable = collected.find((candidate, index) => checks[index]);
    if (playable) {
        return response.send(Object.assign({ ok: true, query }, playable));
    }

    // Nothing passed the check — hand back the first candidate rather than
    // failing outright; the player's own retry can still recover.
    console.warn('[fork-music] no embeddable result for', query, '— returning best guess');
    return response.send(Object.assign({ ok: true, query, unverified: true }, collected[0]));
});
