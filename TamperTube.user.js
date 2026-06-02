// ==UserScript==
// @name         TamperTube
// @namespace    https://github.com/vicholz/userscripts
// @version      1.0.0
// @description  Download menu in YouTube header — decodes all streams including cipher-protected 1080p+
// @author       yt-dlp-web-helper
// @icon         https://www.google.com/s2/favicons?sz=64&domain=youtube.com
// @match        https://www.youtube.com/watch*
// @match        https://youtube.com/watch*
// @grant        GM_addStyle
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

// ============================================================================
// PORTING / MAINTENANCE GUIDE
// ============================================================================
//
// YouTube periodically updates its player JS (base.js), which changes how
// streams are protected. When this script breaks, compare against yt-dlp's
// current implementation to find what changed.
//
// KEY FILES IN yt-dlp SOURCE (https://github.com/yt-dlp/yt-dlp):
//
//   yt_dlp/extractor/youtube/_video.py
//     - _extract_signature_timestamp()  — finds the player URL
//     - signatureCipher handling         — lines ~3374, ~3532
//     - n-challenge handling             — lines ~3685, ~3723
//
//   yt_dlp/extractor/youtube/jsc/_builtin/vendor/yt.solver.core.js
//     - The FULL modern solver (AST-based, uses meriyah parser)
//     - getSolutions() — finds sig+n solvers by "alr","yes" structural marker
//     - preprocessPlayer() — runs the player IIFE and exports solvers
//     - getFromPrepared()  — executes the preprocessed code and extracts fns
//     Reference: https://github.com/yt-dlp/ejs (the upstream EJS project)
//
//   yt_dlp/jsinterp.py
//     - Pure-Python JS interpreter (legacy path, still used as fallback)
//     - extract_function_from_code() — old-style transform array extraction
//
// HOW THE MODERN SOLVER WORKS (yt.solver.core.js approach):
//
//   YouTube's player IIFE contains a "solver" function identified by the
//   structural marker: `something.set("alr", "yes")` inside its body.
//   This call is a YouTube-internal liveness check that's stable across
//   obfuscation rounds (unlike .split("") which appears in many utility fns).
//
//   The solver takes (urlString, paramName, encodedSig) and returns a
//   URL-like object. After setting the n-param and calling the decode method,
//   both sig and n are resolved in one shot.
//
//   yt-dlp's full approach uses meriyah (a JS parser) for AST-based extraction.
//   This script uses a simpler but equivalent approach: run the whole IIFE body
//   via new Function() so all helpers stay in scope, then export the solver by
//   name. This avoids a 500KB parser dependency.
//
// WHEN THINGS BREAK — CHECKLIST:
//
//   1. Open DevTools > Sources > find base.js (path: /s/player/HASH/base.js)
//      Search for: "alr"
//      If not found → YouTube changed the liveness marker → update ALIVENESS_MARKER
//
//   2. If "alr" is found but solver extraction fails:
//      Inspect what precedes `"alr","yes"` — find the enclosing function assignment.
//      Update the backward scan in buildSolver() accordingly.
//
//   3. If the solver URL object has a different interface:
//      Check what methods exist on the returned object.
//      The decode method is the first non-standard method; its name changes each update.
//
//   4. Check yt-dlp's latest commit log for "player" or "jsc" changes:
//      https://github.com/yt-dlp/yt-dlp/commits/master/yt_dlp/extractor/youtube
//
//   5. For the n-param specifically, also see:
//      https://github.com/yt-dlp/yt-dlp/issues?q=n+param
//
// FORMAT OF signatureCipher / cipher:
//   URL-encoded query string with three params:
//     s  = encrypted signature (input to decipher fn)
//     sp = name of the URL param to set the decoded sig on (usually "sig")
//     url= the base stream URL
//
// FORMAT OF ytInitialPlayerResponse:
//   Injected into the page as window.ytInitialPlayerResponse (a JS object).
//   Also embedded in a <script> tag as ytInitialPlayerResponse = {...};
//   streamingData.formats[]        — combined (video+audio) streams, usually ≤720p
//   streamingData.adaptiveFormats[]— video-only and audio-only adaptive streams
//   Each format has either:
//     .url            — plain URL (no cipher needed, just fix the n-param)
//     .signatureCipher — URL-encoded cipher string (needs sig decode + n fix)
//     .cipher         — older name for the same thing
//
// ============================================================================

(function () {
    'use strict';

    // ── Styles ────────────────────────────────────────────────────────────────

    GM_addStyle(`
        #ytdlp-wrap {
            position: relative;
            display: flex;
            align-items: center;
            margin-left: 8px;
            flex-shrink: 0;
        }
        #ytdlp-btn {
            height: 32px;
            padding: 0 12px;
            border-radius: 16px;
            background: #ff0000;
            color: #fff;
            border: none;
            cursor: pointer;
            font-size: 13px;
            font-family: 'YouTube Sans', Roboto, sans-serif;
            font-weight: 600;
            display: flex;
            align-items: center;
            gap: 6px;
            white-space: nowrap;
            transition: background 0.15s;
        }
        #ytdlp-btn:hover { background: #cc0000; }
        #ytdlp-btn.loading { opacity: 0.7; cursor: default; pointer-events: none; }
        #ytdlp-btn .ytdlp-spin { display: inline-block; animation: ytdlp-spin 1s linear infinite; }
        @keyframes ytdlp-spin { to { transform: rotate(360deg); } }

        #ytdlp-panel {
            position: absolute;
            top: calc(100% + 8px);
            left: 0;
            z-index: 99999;
            background: #0f0f0f;
            color: #fff;
            border: 1px solid #333;
            border-radius: 12px;
            width: 360px;
            max-height: 480px;
            overflow-y: auto;
            box-shadow: 0 4px 20px rgba(0,0,0,0.6);
            font-family: 'YouTube Sans', Roboto, sans-serif;
            font-size: 13px;
            display: none;
        }
        #ytdlp-panel.open { display: block; }

        .ytdlp-header {
            padding: 12px 14px 8px;
            font-size: 14px;
            font-weight: 600;
            color: #aaa;
            border-bottom: 1px solid #222;
        }
        .ytdlp-title {
            padding: 10px 14px 4px;
            font-size: 12px;
            color: #aaa;
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }
        .ytdlp-row {
            display: flex;
            align-items: center;
            padding: 8px 14px;
            cursor: pointer;
            border-bottom: 1px solid #1a1a1a;
            text-decoration: none;
            color: #fff;
            transition: background 0.1s;
        }
        .ytdlp-row:hover { background: #222; }
        .ytdlp-row:last-child { border-bottom: none; }
        .ytdlp-badge {
            font-size: 10px;
            padding: 2px 6px;
            border-radius: 4px;
            margin-right: 8px;
            min-width: 36px;
            text-align: center;
            font-weight: 700;
            flex-shrink: 0;
        }
        .badge-video    { background: #1a3a5c; color: #4db8ff; }
        .badge-audio    { background: #1a3a1a; color: #4dff88; }
        .badge-combined { background: #3a2a00; color: #ffc844; }
        .ytdlp-label { flex: 1; }
        .ytdlp-size  { color: #777; font-size: 11px; margin-left: 8px; }
        .ytdlp-note {
            padding: 8px 14px;
            font-size: 11px;
            color: #666;
            border-top: 1px solid #1a1a1a;
            line-height: 1.4;
        }
        .ytdlp-empty { padding: 20px 14px; color: #666; text-align: center; }
        .ytdlp-error { padding: 10px 14px; color: #ff6b6b; font-size: 12px; }

        /* Scrollbar */
        #ytdlp-panel::-webkit-scrollbar { width: 4px; }
        #ytdlp-panel::-webkit-scrollbar-track { background: transparent; }
        #ytdlp-panel::-webkit-scrollbar-thumb { background: #444; border-radius: 2px; }
    `);

    // ── Cipher Decoder ────────────────────────────────────────────────────────
    //
    // APPROACH: InnerTube API with iOS/TVHTML5 client → plain (non-cipher) URLs.
    //
    // WHY: The player IIFE uses strict mode so the solver is NOT on window.
    // new Function/Worker/eval are all blocked by Chrome's Trusted Types CSP.
    // There is no browser-accessible path to run the cipher decoder.
    //
    // SOLUTION: POST to /youtubei/v1/player with the iOS or TVHTML5 client.
    // These clients receive plain `url` fields instead of `signatureCipher` —
    // no decoding needed at all.
    //
    // yt-dlp reference:
    //   _video.py INNERTUBE_CLIENTS — IOS, TVHTML5 entries
    //   _video.py _extract_formats() — plain url vs signatureCipher path
    //
    // IF THIS BREAKS:
    //   1. Check current client versions in yt-dlp _video.py INNERTUBE_CLIENTS
    //   2. If all clients return signatureCipher, YouTube extended cipher to all clients
    //   3. Check yt-dlp commits: github.com/yt-dlp/yt-dlp/commits/master/yt_dlp/extractor/youtube

    const Cipher = (() => {
        let _urlMap = null;
        let _fetchPromise = null;

        function getVideoId() {
            return new URLSearchParams(unsafeWindow.location.search).get('v');
        }

        // Client list — try in order until one returns plain URLs.
        // Keep versions in sync with yt-dlp _base.py INNERTUBE_CLIENTS.
        //
        // ANDROID_VR (1.65.10): yt-dlp notes "clientVersion>1.65 may return SABR streams only"
        //   — this pinned version avoids SABR and requires no PoToken. Best choice.
        //   yt-dlp _base.py ~line 225
        // TVHTML5: no PoToken required, plain URLs, good fallback.
        // IOS / ANDROID: now require PoToken (GVS_PO_TOKEN_POLICY required=True) — skip.
        const CLIENTS = [
            {
                clientName: 'ANDROID_VR',
                clientVersion: '1.65.10',
                deviceMake: 'Oculus',
                deviceModel: 'Quest 3',
                androidSdkVersion: 32,
                osName: 'Android',
                osVersion: '12L',
            },
            {
                clientName: 'TVHTML5',
                clientVersion: '7.20260114.12.00',
            },
            {
                clientName: 'TVHTML5_SIMPLY',
                clientVersion: '1.0',
            },
        ];

        async function fetchPlainUrls() {
            if (_urlMap) return _urlMap;
            if (_fetchPromise) return _fetchPromise;

            const videoId = getVideoId();
            if (!videoId) throw new Error('No video ID in URL');

            const ytcfg      = unsafeWindow.ytcfg;
            const apiKey     = ytcfg?.get?.('INNERTUBE_API_KEY') || '';
            // Use the page's authenticated INNERTUBE_CONTEXT as the base so that
            // visitorData, authState, and session tokens are preserved.
            const pageCtx    = ytcfg?.get?.('INNERTUBE_CONTEXT') || {};
            const pageClient = pageCtx.client || {};

            const CLIENT_IDS = { IOS: 5, ANDROID: 3, ANDROID_VR: 28, TVHTML5: 7, TVHTML5_SIMPLY: 85 };

            _fetchPromise = (async () => {
                for (const client of CLIENTS) {
                    const { clientName, clientVersion } = client;
                    try {
                        // Merge: page auth context first, then our client identity overrides
                        const mergedClient = {
                            ...pageClient,
                            hl: 'en',
                            gl: 'US',
                            ...Object.fromEntries(Object.entries(client).filter(([, v]) => v != null)),
                        };
                        const context = { ...pageCtx, client: mergedClient };
                        const resp = await unsafeWindow.fetch(
                            `/youtubei/v1/player?prettyPrint=false${apiKey ? '&key=' + apiKey : ''}`,
                            {
                                method: 'POST',
                                credentials: 'include',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'X-Youtube-Client-Name': String(CLIENT_IDS[clientName] || 1),
                                    'X-Youtube-Client-Version': clientVersion,
                                },
                                body: JSON.stringify({ videoId, context }),
                            }
                        );
                        if (!resp.ok) {
                            console.warn(`[TamperTube] ${clientName} HTTP ${resp.status}`);
                            continue;
                        }
                        const data = await resp.json();
                        const allFmts = [
                            ...(data?.streamingData?.formats || []),
                            ...(data?.streamingData?.adaptiveFormats || []),
                        ];
                        const plainFmts = allFmts.filter(f => f.url && f.itag);
                        const cipherFmts = allFmts.filter(f => (f.signatureCipher || f.cipher) && f.itag);
                        console.log(`[TamperTube] ${clientName}: ${plainFmts.length} plain, ${cipherFmts.length} cipher, status=${data?.playabilityStatus?.status}`);
                        if (plainFmts.length > 0) {
                            const map = new Map();
                            for (const f of plainFmts) map.set(String(f.itag), f.url);
                            _urlMap = map;
                            _fetchPromise = null;
                            return map;
                        }
                    } catch (e) {
                        console.warn(`[TamperTube] ${clientName} failed:`, e.message);
                    }
                }
                _fetchPromise = null;
                throw new Error('All InnerTube clients returned cipher URLs — update CLIENTS versions');
            })();

            return _fetchPromise;
        }

        document.addEventListener('yt-navigate-finish', () => {
            _urlMap = null;
            _fetchPromise = null;
        });

        async function decodeUrl(fmt) {
            // Plain URL with no cipher — return directly without API call
            if (fmt.rawUrl && !fmt.cipherStr) return fmt.rawUrl;

            // Get itag: prefer the stored itag, else parse from cipher URL
            let itag = fmt.itag ? String(fmt.itag) : null;
            if (!itag && fmt.cipherStr) {
                try {
                    const baseUrl = new URLSearchParams(fmt.cipherStr).get('url');
                    if (baseUrl) itag = new URL(baseUrl).searchParams.get('itag');
                } catch {}
            }

            const urlMap = await fetchPlainUrls();
            const url = itag ? urlMap.get(String(itag)) : null;
            if (url) return url;

            throw new Error(`itag ${itag} not in InnerTube response`);
        }

        return { decodeUrl };
    })();

    // ── Helpers ───────────────────────────────────────────────────────────────

    function mimeToLabel(mimeType) {
        if (!mimeType) return 'Unknown';
        const base = mimeType.split(';')[0].trim();
        const map = {
            'video/mp4': 'MP4', 'video/webm': 'WebM', 'video/3gpp': '3GP',
            'audio/mp4': 'M4A', 'audio/webm': 'WebM', 'audio/ogg': 'OGG',
        };
        return map[base] || base;
    }

    function codecLabel(mimeType) {
        if (!mimeType) return '';
        const match = mimeType.match(/codecs="([^"]+)"/);
        if (!match) return '';
        const codec = match[1].split(',')[0].trim();
        if (codec.startsWith('avc'))    return 'H.264';
        if (codec.startsWith('vp9') || codec.startsWith('vp09')) return 'VP9';
        if (codec.startsWith('av01'))   return 'AV1';
        if (codec.startsWith('mp4a'))   return 'AAC';
        if (codec.startsWith('opus'))   return 'Opus';
        if (codec.startsWith('vorbis')) return 'Vorbis';
        return codec;
    }

    function bitrateLabel(bps) {
        if (!bps) return '';
        if (bps >= 1_000_000) return ` ${(bps / 1_000_000).toFixed(1)} Mbps`;
        return ` ${Math.round(bps / 1000)} kbps`;
    }

    function sizeLabel(fmt) {
        if (!fmt.contentLength) return '';
        return `${(parseInt(fmt.contentLength) / 1_048_576).toFixed(1)} MB`;
    }

    function buildFilename(title, fmt) {
        const safe = (title || 'video').replace(/[/\\:*?"<>|]/g, '_').slice(0, 80);
        const ext  = mimeToLabel(fmt.mimeType).toLowerCase();
        const q    = fmt.qualityLabel || fmt.audioQuality || 'unknown';
        return `${safe}_${q}.${ext}`;
    }

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls)  node.className = cls;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function safeUrl(url) {
        try {
            const parsed = new URL(url);
            return parsed.protocol === 'https:' ? url : null;
        } catch { return null; }
    }

    // ── Core ──────────────────────────────────────────────────────────────────

    // ytInitialPlayerResponse is YouTube's main data blob, injected into the page
    // before the first script runs. It contains videoDetails, streamingData, etc.
    // On SPA navigations it gets replaced — we re-read it on every panel open.
    // yt-dlp reference: _video.py, _extract_yt_initial_variable('ytInitialPlayerResponse')
    function getPlayerResponse() {
        if (unsafeWindow.ytInitialPlayerResponse) return unsafeWindow.ytInitialPlayerResponse;
        for (const s of document.querySelectorAll('script')) {
            const text = s.textContent;
            if (text && text.includes('ytInitialPlayerResponse')) {
                const match = text.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
                if (match) { try { return JSON.parse(match[1]); } catch {} }
            }
        }
        return null;
    }

    // Parses streamingData into three buckets:
    //   combined — formats[] entries that have both video and audio (≤720p)
    //   video    — adaptiveFormats[] video-only (1080p+, needs audio merge)
    //   audio    — adaptiveFormats[] audio-only
    //
    // Each entry carries rawUrl (plain) or cipherStr (needs Cipher.decodeUrl).
    // yt-dlp reference: _video.py, _extract_formats(), fmt_stream handling
    function parseFormats(pr) {
        if (!pr?.streamingData) return { combined: [], video: [], audio: [] };

        const combined = [], video = [], audio = [];
        const allFmts = [
            ...(pr.streamingData.formats || []),
            ...(pr.streamingData.adaptiveFormats || []),
        ];

        for (const fmt of allFmts) {
            const hasCipher = !!(fmt.signatureCipher || fmt.cipher);
            // Include SABR-only formats (no url, no cipher) — they have an itag
            // and the InnerTube API will supply a plain URL for them.
            // Only skip formats with no itag at all (unidentifiable).
            if (!fmt.itag) continue;

            const mime     = fmt.mimeType || '';
            const isVideo  = mime.startsWith('video/');
            const isAudio  = mime.startsWith('audio/');
            const hasAudio = !!(fmt.audioChannels || fmt.audioSampleRate);

            const entry = {
                rawUrl:        fmt.url || null,
                cipherStr:     fmt.signatureCipher || fmt.cipher || null,
                itag:          fmt.itag,
                mimeType:      mime,
                qualityLabel:  fmt.qualityLabel  || null,
                audioQuality:  fmt.audioQuality  || null,
                bitrate:       fmt.bitrate,
                contentLength: fmt.contentLength,
                width:         fmt.width,
                height:        fmt.height,
                fps:           fmt.fps,
            };

            if (isVideo && hasAudio) combined.push(entry);
            else if (isVideo)        video.push(entry);
            else if (isAudio)        audio.push(entry);
        }

        const score = f => f.height || f.bitrate || 0;
        combined.sort((a, b) => score(b) - score(a));
        video.sort((a, b)    => score(b) - score(a));
        audio.sort((a, b)    => (b.bitrate || 0) - (a.bitrate || 0));

        return { combined, video, audio };
    }

    function makeRow(fmt, kind, title, resolvedUrl) {
        const url = safeUrl(resolvedUrl);
        if (!url) return null;

        const container = mimeToLabel(fmt.mimeType);
        const codec     = codecLabel(fmt.mimeType);
        const quality   = fmt.qualityLabel
            || (fmt.audioQuality ? fmt.audioQuality.replace('AUDIO_QUALITY_', '').toLowerCase() : null)
            || '';
        const fps      = fmt.fps ? ` ${fmt.fps}fps` : '';
        const bps      = bitrateLabel(fmt.bitrate);
        const size     = sizeLabel(fmt);
        const filename = buildFilename(title, fmt);

        const badgeClass = kind === 'combined' ? 'badge-combined'
            : kind === 'video' ? 'badge-video' : 'badge-audio';
        const badgeText  = kind === 'combined' ? container
            : kind === 'video' ? (quality || container) : container;
        const labelText  = kind === 'video'
            ? `${quality}${fps} · ${container}${codec ? ' / ' + codec : ''}${bps}`
            : kind === 'combined'
            ? `${quality}${fps} · ${codec || ''}${bps}`
            : `${quality}${bps} · ${codec || container}`;

        const row = el('div', 'ytdlp-row');
        row.style.cursor = 'pointer';
        row.addEventListener('click', () => unsafeWindow.open(url, '_blank'));

        row.appendChild(el('span', `ytdlp-badge ${badgeClass}`, badgeText));
        row.appendChild(el('span', 'ytdlp-label', labelText));
        if (size) row.appendChild(el('span', 'ytdlp-size', size));

        return row;
    }

    async function buildPanel(pr) {
        const title = pr?.videoDetails?.title || document.title;
        const { combined, video, audio } = parseFormats(pr);
        const total = combined.length + video.length + audio.length;
        const frag  = document.createDocumentFragment();

        const shortTitle = title.length > 40 ? title.slice(0, 40) + '…' : title;
        frag.appendChild(el('div', 'ytdlp-header', '⬇ ' + shortTitle));

        if (total === 0) {
            const hasAny = pr?.streamingData?.formats?.length || pr?.streamingData?.adaptiveFormats?.length;
            frag.appendChild(el('div', 'ytdlp-empty',
                hasAny ? 'No decodable streams found.' : 'No streaming data found. Try reloading the page.'));
            return frag;
        }

        const sections = [
            { label: 'Video + Audio', formats: combined, kind: 'combined' },
            { label: 'Video only',    formats: video,    kind: 'video'    },
            { label: 'Audio only',    formats: audio,    kind: 'audio'    },
        ];

        for (const { label, formats, kind } of sections) {
            if (!formats.length) continue;
            frag.appendChild(el('div', 'ytdlp-title', label));
            const urls = await Promise.allSettled(formats.map(f => Cipher.decodeUrl(f)));
            for (let i = 0; i < formats.length; i++) {
                const result = urls[i];
                if (result.status === 'fulfilled' && result.value) {
                    const row = makeRow(formats[i], kind, title, result.value);
                    if (row) frag.appendChild(row);
                } else {
                    // Show decode errors inline — the error message describes what failed
                    const reason   = result.reason?.message || 'decode failed';
                    const errRow   = el('div', 'ytdlp-row');
                    const badge    = el('span', `ytdlp-badge ${
                        kind === 'combined' ? 'badge-combined' : kind === 'video' ? 'badge-video' : 'badge-audio'
                    }`, '!');
                    const lbl = el('span', 'ytdlp-label',
                        `${formats[i].qualityLabel || formats[i].audioQuality || '?'} — ${reason}`);
                    errRow.style.opacity = '0.45';
                    errRow.appendChild(badge);
                    errRow.appendChild(lbl);
                    frag.appendChild(errRow);
                }
            }
        }

        if (video.length && audio.length) {
            frag.appendChild(el('div', 'ytdlp-note',
                'To merge: ffmpeg -i video.webm -i audio.m4a -c copy out.mp4'));
        }

        return frag;
    }

    // ── UI ────────────────────────────────────────────────────────────────────

    function inject() {
        // #ytdlp-wrap is inserted immediately after #start in YouTube's masthead.
        // YouTube's header is a flex row: [#start (logo)] [#center (search)] [#end (buttons)]
        // We inject into that flex row so the button sits inline next to the logo.
        const wrap  = document.createElement('div');
        wrap.id     = 'ytdlp-wrap';
        const btn   = document.createElement('button');
        btn.id      = 'ytdlp-btn';
        btn.title   = 'TamperTube';
        btn.textContent = '⬇ Download';
        const panel = document.createElement('div');
        panel.id    = 'ytdlp-panel';

        wrap.appendChild(btn);
        wrap.appendChild(panel);

        const startEl = document.getElementById('start');
        if (startEl && startEl.parentNode) {
            startEl.parentNode.insertBefore(wrap, startEl.nextSibling);
        } else {
            document.body.appendChild(wrap);
        }

        let open = false;

        btn.addEventListener('click', async () => {
            open = !open;
            panel.classList.toggle('open', open);
            if (!open) return;

            panel.textContent = '';
            panel.appendChild(el('div', 'ytdlp-header', 'Decoding streams…'));
            btn.classList.add('loading');
            btn.textContent = '';
            btn.appendChild(el('span', 'ytdlp-spin', '⟳'));
            btn.appendChild(document.createTextNode(' Loading…'));

            try {
                const pr      = getPlayerResponse();
                const content = await buildPanel(pr);
                panel.textContent = '';
                panel.appendChild(content);
            } catch (e) {
                console.error('[TamperTube] panel build error:', e);
                panel.textContent = '';
                panel.appendChild(el('div', 'ytdlp-header', 'TamperTube'));
                panel.appendChild(el('div', 'ytdlp-error', e.message));
                // Show player JS URL so you can open it in DevTools for debugging
                const pUrl = (() => {
                    for (const s of document.querySelectorAll('script[src]'))
                        if (s.src.includes('/s/player/') && s.src.includes('base.js')) return s.src;
                    return '(player JS URL not found)';
                })();
                panel.appendChild(el('div', 'ytdlp-note', 'Player JS: ' + pUrl));
            } finally {
                btn.classList.remove('loading');
                btn.textContent = '⬇ Download';
            }
        });

        document.addEventListener('click', (e) => {
            if (open && !wrap.contains(e.target)) {
                open = false;
                panel.classList.remove('open');
            }
        });
    }

    // YouTube is a SPA — yt-navigate-finish fires on every video navigation.
    // We tear down and re-inject so the button is always in the current DOM.
    let injected = false;

    function tryInject() {
        if (injected || !document.body) return;
        const startEl = document.getElementById('start');
        if (!startEl) { setTimeout(tryInject, 200); return; }
        inject();
        injected = true;
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        tryInject();
    } else {
        document.addEventListener('DOMContentLoaded', tryInject);
    }

    document.addEventListener('yt-navigate-finish', () => {
        document.getElementById('ytdlp-wrap')?.remove();
        injected = false;
        setTimeout(tryInject, 500);
    });

})();
