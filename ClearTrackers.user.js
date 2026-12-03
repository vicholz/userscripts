// ==UserScript==
// @name         Clear Trackers
// @namespace    https://github.com/vicholz/userscripts
// @version      1.1.0
// @description  Strip tracking parameters and unwrap encoded http(s) redirects. Inspired by ClearURLs.
// @author       Victor Holz
// @homepageURL  https://github.com/vicholz/userscripts
// @downloadURL  https://github.com/vicholz/userscripts/raw/master/ClearTrackers.user.js
// @updateURL    https://github.com/vicholz/userscripts/raw/master/ClearTrackers.user.js
// @match        *://*/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=github.com
// @grant        none
// @run-at       document-start
// ==/UserScript==

// Clear Trackers
//
// Removes tracking query/hash parameters and follows encoded http(s) redirects
// (Google /url, Facebook l.php, YouTube /redirect, Outlook SafeLinks, and similar).
// Redirect parameters may be percent-encoded, base64 (standard or URL-safe), or
// base64 wrapped around gzip, zlib, or raw deflate.
//
// The cleaning model follows ClearURLs (https://github.com/ClearURLs/Addon):
// providers have a host match, parameter rules, optional raw path rules, exceptions,
// and redirections. Rules are bundled in this file so nothing is fetched at runtime.
//
// Login, OAuth/SSO, payment, captcha, and web-archive URLs are left untouched.

(function (root, factory) {
    var api = factory();
    var isNode = false;
    if (typeof module === 'object' && module && module.exports && typeof window === 'undefined') {
        module.exports = api;
        isNode = true;
    }
    if (!isNode && root && typeof root.document !== 'undefined') {
        api.install(root);
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var MAX_UNWRAP_DEPTH = 5;

    // Well-known tracker names. Short or ambiguous names (ref, s, t, tag, hash, q)
    // are provider-scoped below so they are not stripped on unrelated sites.
    var GLOBAL_RULES = [
        'utm(?:_[a-z0-9_]+)?',
        'mtm(?:_[a-z0-9_]+)?',
        'ga_[a-z_]+',
        '_ga',
        '_gl',
        '_gcl_[a-z]+',
        'gclid',
        'gbraid',
        'wbraid',
        'gclsrc',
        'dclid',
        'srsltid',
        'fbclid',
        'fb_action_ids',
        'fb_action_types',
        'fb_source',
        'fb_ref',
        'mibextid',
        'mc_(?:cid|eid|tc)',
        'mkt_tok',
        'msclkid',
        'twclid',
        '__twitter_impression',
        'igsh(?:id)?',
        'yclid',
        'ysclid',
        'ymclid',
        '_openstat',
        'ttclid',
        'epik',
        'irclickid',
        'spm(?:[._-][a-z0-9_]+)?',
        'si',
        'usqp',
        '_hsenc',
        '_hsmi',
        '__hstc',
        '__hssc',
        '__hsfp',
        'hsCtaTracking',
        'vero_id',
        'vero_conv',
        'oly_(?:anon|enc)_id',
        'rb_clickid',
        's_cid',
        'wickedid',
        'ml_subscriber(?:_hash)?',
        'cmpid',
        'otm_[a-z_]+',
        'itm_(?:source|medium|campaign|content|term|id)',
        'pk_(?:campaign|kwd|source|medium|content|cid)',
        'sc_(?:cid|cmp|eid)',
        'icid',
        'zanpid',
        'hmb_(?:campaign|medium|source)',
        'wt\\.mc_id',
        '_kx'
    ];

    // Generic bounce-link parameter names. `q` is intentionally absent: it is the
    // search query on most sites and is only unwrapped for known redirect paths.
    var GENERIC_REDIRECT_PARAMS = [
        'url', 'u', 'redir', 'redirect', 'redirect_url', 'redirecturl',
        'target', 'target_url', 'dest', 'destination', 'destination_url',
        'goto', 'next', 'link', 'out', 'to', 'href', 'external_url',
        'continue', 'continue_url', 'return_url', 'returnurl',
        'outbound', 'open_url', 'mpre', 'murl'
    ];

    var GENERIC_REDIRECT_SET = Object.create(null);
    for (var genericIndex = 0; genericIndex < GENERIC_REDIRECT_PARAMS.length; genericIndex++) {
        GENERIC_REDIRECT_SET[GENERIC_REDIRECT_PARAMS[genericIndex]] = true;
    }

    // Names that are credentials or auth material, not bounce links. A base64
    // blob in one of these must not be treated as a redirect, even if the
    // decoded bytes happen to be a URL. JWTs are also rejected by shape
    // (three dot-separated segments) before any decode.
    var ENCODED_REDIRECT_DENY = {
        state: true,
        code: true,
        nonce: true,
        token: true,
        jwt: true,
        assertion: true,
        access_token: true,
        refresh_token: true,
        id_token: true,
        idtoken: true,
        auth_token: true,
        authtoken: true,
        session: true,
        sessionid: true,
        csrf: true,
        csrf_token: true,
        sig: true,
        signature: true,
        client_secret: true,
        code_challenge: true,
        code_verifier: true,
        samlrequest: true,
        samlresponse: true,
        samlart: true,
        relaystate: true
    };

    var MAX_BASE64_CHARS = 8192;
    var MAX_COMPRESSED_BYTES = 65536;
    var MAX_INFLATE_OUTPUT = 65536;
    var MAX_INFLATE_SYMBOLS = 200000;

    var SENSITIVE_PATH = /(?:^|\/)(?:oauth2?|openid-connect|openid|authorize|signin|sign-in|login|log-in|logout|log-out|sso|saml|auth|wp-login|checkout|checkouts|payment|payments|billing|recaptcha|hcaptcha|captcha|two-factor|2fa|mfa)(?:\.php)?(?:\/|$)/i;
    var PAY_PATH = /(?:^|\/)pay(?:\/|$)/i;

    var originalHistoryReplace = new WeakMap();
    var observedRoots = new WeakSet();
    var cleaning = new WeakSet();
    var ruleCache = new Map();

    function isHost(hostname, rootDomain) {
        var host = String(hostname || '').toLowerCase().replace(/\.$/, '');
        var base = String(rootDomain || '').toLowerCase();
        return host === base || host.slice(-(base.length + 1)) === '.' + base;
    }

    function suffixAfterLabel(hostname, label) {
        var host = String(hostname || '').toLowerCase().replace(/\.$/, '');
        var needle = '.' + label + '.';
        var at = host.lastIndexOf(needle);
        if (host === label) return '';
        if (host.indexOf(label + '.') === 0) return host.slice(label.length + 1);
        if (at !== -1) return host.slice(at + needle.length);
        return null;
    }

    function isAmazonHost(hostname) {
        var suffix = suffixAfterLabel(hostname, 'amazon');
        if (suffix == null || suffix === '') return false;
        return /^(?:com|ca|cn|de|eg|es|fr|in|it|nl|pl|sa|se|sg|ae|eu|com\.au|com\.be|com\.br|com\.mx|com\.tr|co\.jp|co\.uk|co\.za)$/i.test(suffix);
    }

    function isEbayHost(hostname) {
        if (isHost(hostname, 'ebaydesc.com')) return true;
        var suffix = suffixAfterLabel(hostname, 'ebay');
        if (suffix == null || suffix === '') return false;
        return /^(?:com|ca|cn|de|es|fr|ie|it|nl|ph|pl|ch|at|be|sg|com\.au|com\.hk|com\.my|com\.sg|co\.uk|co\.th)$/i.test(suffix);
    }

    function isGoogleHost(hostname) {
        var suffix = suffixAfterLabel(hostname, 'google');
        if (suffix == null || suffix === '') return false;
        if (/^[a-z]{2,3}$/i.test(suffix)) return true;
        if (/^(?:com|co|org|net|ac|gov)\.[a-z]{2}$/i.test(suffix)) return true;
        return suffix.toLowerCase() === 'cat';
    }

    function extractGoogleAmp(url) {
        var match = url.pathname.match(/^\/amp\/s\/([^/]+)(\/.*)?$/i);
        if (!match) return null;
        var host = match[1];
        if (!/^[a-z0-9.-]+$/i.test(host)) return null;
        if (host.indexOf('..') !== -1 || host.charAt(0) === '.' || host.charAt(host.length - 1) === '.') return null;
        return 'https://' + host + (match[2] || '/') + url.search + url.hash;
    }

    function extractBareQuery(url) {
        var query = url.search.charAt(0) === '?' ? url.search.slice(1) : url.search;
        if (!query) return null;
        return decodeRedirectTarget(query);
    }

    var PROVIDER_DEFS = [
        {
            name: 'amazon',
            match: function (url) { return isAmazonHost(url.hostname); },
            rules: [
                'p[fd]_rd_[a-z0-9_]*',
                'qid',
                'srs?',
                '__mk_[a-z0-9_]+',
                'spIA',
                'ms3_c',
                'refRID',
                'coliid',
                'colid',
                'smid',
                'sprefix',
                'crid',
                'linkCode',
                'linkId',
                'creativeASIN',
                'ascsubtag',
                'aaxitk',
                'camp',
                'creative',
                'tag',
                'ref_',
                'content-id',
                'dib',
                'dib_tag',
                'social_share',
                'rnid',
                'dchild'
            ],
            rawRules: ['\\/ref=[^/]*'],
            exceptions: [
                '(?:^|/)message-us(?:/|$)',
                '(?:^|/)ap/(?:signin|register|cvf|mfa)(?:/|$)',
                '(?:^|/)gp/(?:video|redirector\\.html)(?:/|$)'
            ]
        },
        {
            name: 'google',
            match: function (url) { return isGoogleHost(url.hostname); },
            rules: [
                'ved', 'ei', 'biw', 'bih', 'sa', 'usg', 'ust', 'source', 'sourceid',
                'sxsrf', 'rlz', 'oq', 'esrc', 'uact', 'cad', 'aqs', 'sei', 'vet',
                'iflsig', 'pcampaignid', 'sca_esv', 'sca_upv', 'gs_l', 'gs_lcp', 'gs_ssp',
                'gfe_rd', 'gws_rd', 'kgs', 'sclient'
            ],
            exceptions: [
                '(?:^|/)complete/search(?:/|$)',
                '(?:^|/)searchbyimage(?:/|$)'
            ],
            redirects: [
                { path: /^\/url\/?$/i, params: ['url', 'q'] },
                { path: /^\/amp\/s\/[^/]+/i, extract: extractGoogleAmp },
                { params: ['adurl'] }
            ]
        },
        {
            name: 'google-ads',
            match: function (url) {
                return isHost(url.hostname, 'googleadservices.com') || isHost(url.hostname, 'doubleclick.net');
            },
            redirects: [{ params: ['adurl', 'url'] }]
        },
        {
            name: 'youtube',
            match: function (url) {
                return isHost(url.hostname, 'youtube.com') ||
                    isHost(url.hostname, 'youtu.be') ||
                    isHost(url.hostname, 'youtube-nocookie.com');
            },
            rules: ['feature', 'pp', 'kw'],
            exceptions: ['(?:^|/)(?:signin|logout|account|premium)(?:/|$)'],
            redirects: [{ path: /^\/redirect\/?$/i, params: ['q', 'url'] }]
        },
        {
            name: 'facebook',
            match: function (url) {
                return isHost(url.hostname, 'facebook.com') ||
                    isHost(url.hostname, 'fb.com') ||
                    isHost(url.hostname, 'messenger.com');
            },
            rules: [
                '__tn__', 'comment_tracking', 'hc_ref', 'hc_location', '_rdr', 'rdc', 'rdr',
                'paipv', 'eav', 'sfnsn', 'idorvanity', 'referral_code', 'action_history',
                'ftentidentifier', 'ls_ref'
            ],
            exceptions: [
                '(?:^|/)(?:plugins|ajax|dialog|sharer|login|checkpoint|privacy)(?:/|$)',
                '(?:^|/)photo\\.php$'
            ],
            redirects: [{ path: /^\/l\.php\/?$/i, params: ['u', 'url'] }]
        },
        {
            name: 'instagram',
            match: function (url) { return isHost(url.hostname, 'instagram.com'); },
            redirects: [{
                when: function (url) { return url.hostname.toLowerCase() === 'l.instagram.com'; },
                params: ['u', 'url']
            }]
        },
        {
            name: 'x',
            match: function (url) {
                return isHost(url.hostname, 'x.com') || isHost(url.hostname, 'twitter.com');
            },
            rules: ['s', 't', 'src', 'ref_src', 'cn', 'ref_url'],
            exceptions: ['(?:^|/)(?:i/redirect|oauth|login|i/flow)(?:/|$)']
        },
        {
            name: 'reddit',
            match: function (url) {
                return isHost(url.hostname, 'reddit.com') ||
                    isHost(url.hostname, 'redd.it') ||
                    isHost(url.hostname, 'redditmail.com');
            },
            rules: [
                'share_id', 'correlation_id', 'ref_campaign', 'ref_source', 'rdt',
                '\\$deep_link', '\\$3p', '\\$original_url', '_branch_match_id'
            ],
            redirects: [{
                when: function (url) {
                    return url.hostname.toLowerCase() === 'out.reddit.com' || isHost(url.hostname, 'redditmail.com');
                },
                params: ['url']
            }]
        },
        {
            name: 'ebay',
            match: function (url) { return isEbayHost(url.hostname); },
            rules: [
                '_trkparms', '_trksid', '_from', 'hash', 'mkcid', 'mkrid', 'mkevt',
                'mkpid', 'campid', 'toolid', 'customid', 'amdata'
            ],
            exceptions: ['(?:^|/)(?:signin|signout|checkout|myebay)(?:/|$)'],
            redirects: [{
                when: function (url) {
                    return url.hostname.toLowerCase().indexOf('rover.ebay.') !== -1 || /^\/rover(?:\/|$)/i.test(url.pathname);
                },
                params: ['mpre', 'url']
            }]
        },
        {
            name: 'aliexpress',
            match: function (url) {
                return isHost(url.hostname, 'aliexpress.com') ||
                    isHost(url.hostname, 'aliexpress.ru') ||
                    isHost(url.hostname, 'aliexpress.us');
            },
            rules: [
                'ws_ab_test', 'btsid', 'algo_expid', 'algo_pvid', 'gps-id',
                'scm(?:[_-][a-z0-9_-]+)?', 'aff_trace_key', 'aff_platform', 'aff_request_id',
                'terminal_id', 'mall_affr', 'cv', 'af'
            ],
            exceptions: ['(?:^|/)(?:login|signin)(?:/|$)']
        },
        {
            name: 'tiktok',
            match: function (url) { return isHost(url.hostname, 'tiktok.com'); },
            rules: [
                '_r', 'u_code', 'share_app_id', 'share_author_id', 'share_link_id',
                'is_from_webapp', 'sender_device', 'sender_web_id', 'is_copy_url',
                'referer_url', 'refer', 'ug_source', 'ugbiz_name', 'enter_method'
            ]
        },
        {
            name: 'linkedin',
            match: function (url) {
                return isHost(url.hostname, 'linkedin.com') || isHost(url.hostname, 'lnkd.in');
            },
            rules: ['trk', 'trkInfo', 'trackingId', 'lipi', 'midToken', 'midSig', 'refId', 'eBP'],
            exceptions: ['(?:^|/)(?:login|signup|uas|checkpoint|oauth|authwall)(?:/|$)'],
            redirects: [
                { path: /^\/safety\/go\/?$/i, params: ['url'] },
                { path: /^\/redir\/redirect\/?$/i, params: ['url'] },
                { path: /^\/slink\/?$/i, params: ['url', 'u'] }
            ]
        },
        {
            name: 'imdb',
            match: function (url) { return isHost(url.hostname, 'imdb.com'); },
            rules: ['ref_']
        },
        {
            name: 'outlook-safelinks',
            match: function (url) {
                return /(?:^|\.)safelinks\.protection\.outlook\.com$/i.test(url.hostname);
            },
            redirects: [{ params: ['url'] }]
        },
        {
            name: 'slack',
            match: function (url) {
                return isHost(url.hostname, 'slack-redir.net') || isHost(url.hostname, 'slack.com');
            },
            redirects: [{
                when: function (url) {
                    return isHost(url.hostname, 'slack-redir.net') || /^\/(?:link|redir)(?:\/|$)/i.test(url.pathname);
                },
                params: ['url']
            }]
        },
        {
            name: 'discord',
            match: function (url) {
                return isHost(url.hostname, 'discord.com') || isHost(url.hostname, 'discordapp.com');
            },
            redirects: [{ path: /^\/safety(?:\/check)?\/?$/i, params: ['url'] }]
        },
        {
            name: 'steam',
            match: function (url) {
                return isHost(url.hostname, 'steamcommunity.com') || isHost(url.hostname, 'steampowered.com');
            },
            redirects: [{ path: /^\/linkfilter\/?$/i, params: ['url', 'u'] }]
        },
        {
            name: 'tumblr',
            // t.umblr.com is the bounce host. It is not a subdomain of tumblr.com.
            match: function (url) {
                return isHost(url.hostname, 'tumblr.com') || isHost(url.hostname, 'umblr.com');
            },
            redirects: [{ path: /^\/redirect\/?$/i, params: ['z', 'url'] }]
        },
        {
            name: 'href.li',
            match: function (url) { return url.hostname.toLowerCase() === 'href.li'; },
            redirects: [{ extract: extractBareQuery }]
        }
    ];

    var PROVIDERS = PROVIDER_DEFS.map(compileProvider);

    var seenNames = Object.create(null);
    for (var p = 0; p < PROVIDERS.length; p++) {
        if (seenNames[PROVIDERS[p].name]) throw new Error('Duplicate Clear Trackers provider: ' + PROVIDERS[p].name);
        seenNames[PROVIDERS[p].name] = true;
    }
    ruleFor([]);
    for (var v = 0; v < PROVIDERS.length; v++) ruleFor([PROVIDERS[v]]);

    function compileProvider(def) {
        return {
            name: def.name,
            match: def.match,
            rules: def.rules || [],
            rawRules: (def.rawRules || []).map(function (source) { return new RegExp(source, 'gi'); }),
            exceptions: (def.exceptions || []).map(function (source) { return new RegExp(source, 'i'); }),
            redirects: def.redirects || []
        };
    }

    function ruleFor(providers) {
        var key = [];
        for (var i = 0; i < providers.length; i++) key.push(providers[i].name);
        var cacheKey = key.join('|') || '-';
        var cached = ruleCache.get(cacheKey);
        if (cached) return cached;
        var parts = GLOBAL_RULES.slice();
        for (var j = 0; j < providers.length; j++) {
            var rules = providers[j].rules;
            for (var r = 0; r < rules.length; r++) parts.push(rules[r]);
        }
        var source = '^(?:' + parts.map(function (part) { return '(?:' + part + ')'; }).join('|') + ')$';
        var compiled = new RegExp(source, 'i');
        ruleCache.set(cacheKey, compiled);
        return compiled;
    }

    function applicableProviders(url) {
        var list = [];
        for (var i = 0; i < PROVIDERS.length; i++) {
            var provider = PROVIDERS[i];
            if (!provider.match(url)) continue;
            var blocked = false;
            for (var e = 0; e < provider.exceptions.length; e++) {
                if (provider.exceptions[e].test(url.pathname)) {
                    blocked = true;
                    break;
                }
            }
            if (!blocked) list.push(provider);
        }
        return list;
    }

    function rawParams(search) {
        var out = [];
        if (!search || search === '?') return out;
        var body = search.charAt(0) === '?' ? search.slice(1) : search;
        if (!body) return out;
        var parts = body.split('&');
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i];
            if (!part) continue;
            var eq = part.indexOf('=');
            if (eq === -1) out.push({ name: part, value: '' });
            else out.push({ name: part.slice(0, eq), value: part.slice(eq + 1) });
        }
        return out;
    }

    function safeDecode(value) {
        try {
            return decodeURIComponent(String(value).replace(/\+/g, ' '));
        } catch (e) {
            return String(value);
        }
    }

    function acceptHttpUrl(value) {
        if (!/^https?:\/\//i.test(value)) return null;
        if (/[\u0000-\u0020\u007F\\<>]/.test(value)) return null;
        var parsed;
        try {
            parsed = new URL(value);
        } catch (e) {
            return null;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (!parsed.hostname) return null;
        if (parsed.username || parsed.password) return null;
        return value;
    }

    // --- base64 and deflate -------------------------------------------------
    // Synchronous and dependency-free so document-start and click handlers can
    // use it. Inflate output, input, and symbol counts are capped so a hostile
    // blob cannot expand without bound.

    var B64_INDEX = (function () {
        var map = new Uint8Array(128);
        var i;
        for (i = 0; i < 128; i++) map[i] = 255;
        var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        for (i = 0; i < alphabet.length; i++) map[alphabet.charCodeAt(i)] = i;
        return map;
    })();

    var LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    var LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    var DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    var DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    var CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    var EMPTY_TREE = [];

    function decodeBase64(input) {
        if (typeof input !== 'string') return null;
        var source = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        if (!source || source.length > MAX_BASE64_CHARS) return null;
        var pad = 0;
        while (source.length > 0 && source.charAt(source.length - 1) === '=') {
            pad++;
            source = source.slice(0, -1);
        }
        if (pad > 2) return null;
        if ((source.length + pad) % 4 === 1) return null;
        var mod = source.length % 4;
        if (mod === 1) return null;
        var out = new Uint8Array(Math.floor((source.length * 3) / 4));
        var o = 0;
        var i = 0;
        while (i + 4 <= source.length) {
            var c0 = B64_INDEX[source.charCodeAt(i)];
            var c1 = B64_INDEX[source.charCodeAt(i + 1)];
            var c2 = B64_INDEX[source.charCodeAt(i + 2)];
            var c3 = B64_INDEX[source.charCodeAt(i + 3)];
            if (c0 === 255 || c1 === 255 || c2 === 255 || c3 === 255) return null;
            out[o++] = (c0 << 2) | (c1 >> 4);
            out[o++] = ((c1 & 15) << 4) | (c2 >> 2);
            out[o++] = ((c2 & 3) << 6) | c3;
            i += 4;
        }
        if (i < source.length) {
            var d0 = B64_INDEX[source.charCodeAt(i)];
            var d1 = B64_INDEX[source.charCodeAt(i + 1)];
            if (d0 === 255 || d1 === 255) return null;
            out[o++] = (d0 << 2) | (d1 >> 4);
            if (source.length - i === 3) {
                var d2 = B64_INDEX[source.charCodeAt(i + 2)];
                if (d2 === 255) return null;
                out[o++] = ((d1 & 15) << 4) | (d2 >> 2);
            } else if (source.length - i !== 2) {
                return null;
            }
        }
        return o === out.length ? out : out.subarray(0, o);
    }

    function BitReader(bytes) {
        this.b = bytes;
        this.p = 0;
        this.buf = 0;
        this.n = 0;
    }

    BitReader.prototype.bits = function (count) {
        if (count === 0) return 0;
        var data = this.b;
        while (this.n < count) {
            if (this.p >= data.length) return -1;
            this.buf |= data[this.p++] << this.n;
            this.n += 8;
        }
        var value = this.buf & ((1 << count) - 1);
        this.buf >>>= count;
        this.n -= count;
        return value;
    };

    BitReader.prototype.align = function () {
        var drop = this.n & 7;
        if (drop && this.bits(drop) < 0) return false;
        return this.n === 0;
    };

    function buildHuffmanTree(lengths) {
        var counts = [];
        var max = 0;
        var used = 0;
        var i;
        for (i = 0; i < lengths.length; i++) {
            var len = lengths[i] | 0;
            if (!len) continue;
            if (len > 15) return null;
            counts[len] = (counts[len] || 0) + 1;
            if (len > max) max = len;
            used++;
        }
        if (!used) return EMPTY_TREE;
        var next = [];
        var code = 0;
        for (var bits = 1; bits <= max; bits++) {
            code = (code + (counts[bits - 1] || 0)) << 1;
            next[bits] = code;
        }
        var root = [null, null];
        for (i = 0; i < lengths.length; i++) {
            var length = lengths[i] | 0;
            if (!length) continue;
            var assigned = next[length]++;
            if (assigned >= (1 << length)) return null;
            var node = root;
            for (var bit = length - 1; bit >= 0; bit--) {
                var side = (assigned >>> bit) & 1;
                if (bit === 0) {
                    if (node[side] != null) return null;
                    node[side] = i;
                } else {
                    if (node[side] == null) node[side] = [null, null];
                    else if (typeof node[side] !== 'object') return null;
                    node = node[side];
                }
            }
        }
        return root;
    }

    function decodeSymbol(reader, tree) {
        if (tree === EMPTY_TREE) return -1;
        var node = tree;
        while (node && typeof node === 'object') {
            var bit = reader.bits(1);
            if (bit < 0) return -1;
            node = node[bit];
        }
        return typeof node === 'number' ? node : -1;
    }

    function fixedHuffmanTrees() {
        var lit = new Array(288);
        var dist = new Array(32);
        var i;
        for (i = 0; i <= 143; i++) lit[i] = 8;
        for (i = 144; i <= 255; i++) lit[i] = 9;
        for (i = 256; i <= 279; i++) lit[i] = 7;
        for (i = 280; i <= 287; i++) lit[i] = 8;
        for (i = 0; i < 32; i++) dist[i] = 5;
        var litTree = buildHuffmanTree(lit);
        var distTree = buildHuffmanTree(dist);
        if (!litTree || !distTree || litTree === EMPTY_TREE || distTree === EMPTY_TREE) {
            throw new Error('Clear Trackers: fixed Huffman trees failed to build');
        }
        return { lit: litTree, dist: distTree };
    }

    var FIXED_TREES = fixedHuffmanTrees();

    function readDynamicTrees(reader) {
        var hlit = reader.bits(5);
        var hdist = reader.bits(5);
        var hclen = reader.bits(4);
        if (hlit < 0 || hdist < 0 || hclen < 0) return null;
        hlit += 257;
        hdist += 1;
        hclen += 4;
        var clens = new Array(19);
        var i;
        for (i = 0; i < 19; i++) clens[i] = 0;
        for (i = 0; i < hclen; i++) {
            var clen = reader.bits(3);
            if (clen < 0) return null;
            clens[CLEN_ORDER[i]] = clen;
        }
        var clTree = buildHuffmanTree(clens);
        if (!clTree || clTree === EMPTY_TREE) return null;
        var total = hlit + hdist;
        var lengths = new Array(total);
        var n = 0;
        while (n < total) {
            var sym = decodeSymbol(reader, clTree);
            if (sym < 0 || sym > 18) return null;
            if (sym < 16) {
                lengths[n++] = sym;
            } else {
                var repeat;
                var value = 0;
                if (sym === 16) {
                    if (!n) return null;
                    repeat = reader.bits(2);
                    if (repeat < 0) return null;
                    repeat += 3;
                    value = lengths[n - 1];
                } else if (sym === 17) {
                    repeat = reader.bits(3);
                    if (repeat < 0) return null;
                    repeat += 3;
                } else {
                    repeat = reader.bits(7);
                    if (repeat < 0) return null;
                    repeat += 11;
                }
                if (n + repeat > total) return null;
                while (repeat--) lengths[n++] = value;
            }
        }
        var litTree = buildHuffmanTree(lengths.slice(0, hlit));
        var distTree = buildHuffmanTree(lengths.slice(hlit));
        if (!litTree || !distTree) return null;
        return { lit: litTree, dist: distTree };
    }

    function inflateStored(reader, out, state) {
        if (!reader.align()) return false;
        if (reader.p + 4 > reader.b.length) return false;
        var len = reader.b[reader.p] | (reader.b[reader.p + 1] << 8);
        var nlen = reader.b[reader.p + 2] | (reader.b[reader.p + 3] << 8);
        reader.p += 4;
        if ((len ^ 0xffff) !== nlen) return false;
        if (reader.p + len > reader.b.length) return false;
        if (state.len + len > state.max) return false;
        out.set(reader.b.subarray(reader.p, reader.p + len), state.len);
        state.len += len;
        reader.p += len;
        return true;
    }

    function inflateCodes(reader, out, state, litTree, distTree) {
        while (state.symbols < MAX_INFLATE_SYMBOLS) {
            state.symbols++;
            var sym = decodeSymbol(reader, litTree);
            if (sym < 0) return false;
            if (sym < 256) {
                if (state.len >= state.max) return false;
                out[state.len++] = sym;
            } else if (sym === 256) {
                return true;
            } else if (sym <= 285) {
                var lenExtra = reader.bits(LEN_EXTRA[sym - 257]);
                if (lenExtra < 0) return false;
                var length = LEN_BASE[sym - 257] + lenExtra;
                var distSym = decodeSymbol(reader, distTree);
                if (distSym < 0 || distSym > 29) return false;
                var distExtra = reader.bits(DIST_EXTRA[distSym]);
                if (distExtra < 0) return false;
                var distance = DIST_BASE[distSym] + distExtra;
                if (distance < 1 || distance > state.len) return false;
                if (state.len + length > state.max) return false;
                for (var k = 0; k < length; k++) out[state.len] = out[state.len++ - distance];
            } else {
                return false;
            }
        }
        return false;
    }

    function inflate(bytes) {
        if (!bytes || !bytes.length || bytes.length > MAX_COMPRESSED_BYTES) return null;
        var reader = new BitReader(bytes);
        var out = new Uint8Array(MAX_INFLATE_OUTPUT);
        var state = { len: 0, symbols: 0, max: MAX_INFLATE_OUTPUT };
        var bfinal = 0;
        var blocks = 0;
        while (!bfinal) {
            if (++blocks > 32) return null;
            bfinal = reader.bits(1);
            var btype = reader.bits(2);
            if (bfinal < 0 || btype < 0) return null;
            var ok = false;
            if (btype === 0) ok = inflateStored(reader, out, state);
            else if (btype === 1) ok = inflateCodes(reader, out, state, FIXED_TREES.lit, FIXED_TREES.dist);
            else if (btype === 2) {
                var trees = readDynamicTrees(reader);
                if (!trees) return null;
                ok = inflateCodes(reader, out, state, trees.lit, trees.dist);
            }
            if (!ok) return null;
        }
        return { out: out.subarray(0, state.len), consumed: reader.p };
    }

    var CRC_TABLE = (function () {
        var table = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[n] = c >>> 0;
        }
        return table;
    })();

    function crc32(bytes) {
        var c = 0xffffffff;
        for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    function adler32(bytes) {
        var a = 1;
        var b = 0;
        var i = 0;
        while (i < bytes.length) {
            var end = Math.min(bytes.length, i + 5552);
            for (; i < end; i++) {
                a += bytes[i];
                b += a;
            }
            a %= 65521;
            b %= 65521;
        }
        return ((b << 16) | a) >>> 0;
    }

    function readU32LE(bytes, offset) {
        return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    }

    function readU32BE(bytes, offset) {
        return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    }

    function gunzip(bytes) {
        if (!bytes || bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8) return null;
        var flags = bytes[3];
        if (flags & 0xe0) return null;
        var pos = 10;
        if (flags & 4) {
            if (pos + 2 > bytes.length) return null;
            pos += 2 + (bytes[pos] | (bytes[pos + 1] << 8));
        }
        if (flags & 8) {
            while (pos < bytes.length && bytes[pos] !== 0) pos++;
            pos++;
        }
        if (flags & 16) {
            while (pos < bytes.length && bytes[pos] !== 0) pos++;
            pos++;
        }
        if (flags & 2) pos += 2;
        if (pos <= 0 || pos >= bytes.length - 8) return null;
        var result = inflate(bytes.subarray(pos));
        if (!result || bytes.length - (pos + result.consumed) !== 8) return null;
        var trailer = pos + result.consumed;
        if (readU32LE(bytes, trailer) !== crc32(result.out)) return null;
        if (readU32LE(bytes, trailer + 4) !== (result.out.length >>> 0)) return null;
        return result.out;
    }

    function isZlibHeader(bytes) {
        if (!bytes || bytes.length < 6) return false;
        var cmf = bytes[0];
        var flg = bytes[1];
        if ((cmf & 15) !== 8 || (cmf >> 4) > 7) return false;
        if (((cmf << 8) + flg) % 31 !== 0) return false;
        if (flg & 32) return false;
        return true;
    }

    function inflateZlib(bytes) {
        if (!isZlibHeader(bytes)) return null;
        var result = inflate(bytes.subarray(2));
        if (!result || bytes.length - (2 + result.consumed) !== 4) return null;
        if (readU32BE(bytes, 2 + result.consumed) !== adler32(result.out)) return null;
        return result.out;
    }

    function inflateRawStrict(bytes) {
        var result = inflate(bytes);
        if (!result || result.consumed !== bytes.length) return null;
        return result.out;
    }

    function utf8Strict(bytes) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
            return null;
        }
    }

    function payloadRedirect(text) {
        if (!text || text.length > 4096) return null;
        if (text.charAt(0) === '{') {
            var obj;
            try { obj = JSON.parse(text); } catch (e) { return null; }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
            var keys = Object.keys(obj);
            if (!keys.length || keys.length > 8) return null;
            for (var i = 0; i < keys.length; i++) {
                if (typeof obj[keys[i]] !== 'string') continue;
                if (!GENERIC_REDIRECT_SET[keys[i].toLowerCase()]) continue;
                var fromJson = acceptHttpUrl(obj[keys[i]].trim());
                if (fromJson) return fromJson;
            }
            return null;
        }
        if (text.indexOf('=') === -1 || /\s/.test(text)) return null;
        var parts = rawParams('?' + text);
        if (!parts.length || parts.length > 8) return null;
        for (var p = 0; p < parts.length; p++) {
            if (!GENERIC_REDIRECT_SET[safeDecode(parts[p].name).toLowerCase()]) continue;
            var fromQuery = acceptHttpUrl(safeDecode(parts[p].value).trim());
            if (fromQuery) return fromQuery;
        }
        return null;
    }

    function textToRedirect(bytes, allowPayload) {
        var text = utf8Strict(bytes);
        if (text == null) return null;
        text = text.replace(/^\uFEFF/, '').trim();
        if (!text) return null;
        var direct = acceptHttpUrl(text);
        if (direct) return direct;
        if (/%[0-9a-f]{2}/i.test(text)) {
            try {
                var decoded = decodeURIComponent(text.replace(/\+/g, '%20')).trim();
                var nested = acceptHttpUrl(decoded);
                if (nested) return nested;
            } catch (e) { /* not a percent-encoded URL */ }
        }
        return allowPayload ? payloadRedirect(text) : null;
    }

    function interpretEncodedBytes(bytes, allowPayload, allowRawDeflate) {
        if (!bytes || !bytes.length || bytes.length > MAX_COMPRESSED_BYTES) return null;
        if (bytes.length >= 3 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
            var gzipped = gunzip(bytes);
            return gzipped ? textToRedirect(gzipped, allowPayload) : null;
        }
        if (isZlibHeader(bytes)) {
            var zipped = inflateZlib(bytes);
            return zipped ? textToRedirect(zipped, allowPayload) : null;
        }
        var plain = textToRedirect(bytes, allowPayload);
        if (plain) return plain;
        if (!allowRawDeflate || utf8Strict(bytes) != null) return null;
        var raw = inflateRawStrict(bytes);
        return raw ? textToRedirect(raw, allowPayload) : null;
    }

    function tryEncodedRedirect(value, allowPayload, allowPrefix, allowRawDeflate) {
        if (typeof value !== 'string') return null;
        var trimmed = value.trim();
        if (trimmed.length < 12 || trimmed.length > MAX_BASE64_CHARS) return null;
        if (trimmed.indexOf('.') !== -1) return null;
        if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
        var bytes = decodeBase64(trimmed);
        if (bytes) return interpretEncodedBytes(bytes, allowPayload, allowRawDeflate);
        // Bing click wrappers prefix the base64 with "a1". Only try a short
        // prefix when the whole value is not itself valid base64.
        if (!allowPrefix) return null;
        for (var n = 1; n <= 3 && n < trimmed.length; n++) {
            var head = trimmed.slice(0, n);
            var tail = trimmed.slice(n);
            if (!/^[A-Za-z0-9]+$/.test(head)) break;
            if (!/^[A-Za-z0-9+/_-]{12,}={0,2}$/.test(tail)) continue;
            var suffix = decodeBase64(tail);
            if (!suffix) continue;
            var found = interpretEncodedBytes(suffix, allowPayload, allowRawDeflate);
            if (found) return found;
        }
        return null;
    }

    function decodeRedirectTarget(raw) {
        if (typeof raw !== 'string' || !raw) return null;
        var current = raw.trim();
        for (var i = 0; i < 3; i++) {
            var direct = acceptHttpUrl(current);
            if (direct) return direct;
            var encoded = tryEncodedRedirect(current, true, true, true);
            if (encoded) return encoded;
            if (!/%[0-9a-f]{2}/i.test(current)) return null;
            var next;
            try {
                next = decodeURIComponent(current.replace(/\+/g, '%20'));
            } catch (e) {
                return null;
            }
            if (next === current) return null;
            current = next.trim();
        }
        return acceptHttpUrl(current) || tryEncodedRedirect(current, true, true, true);
    }

    function sameHref(a, b) {
        try {
            return new URL(a).href === new URL(b).href;
        } catch (e) {
            return a === b;
        }
    }

    function firstHttpParam(url, names) {
        if (!names || !names.length) return null;
        var wanted = Object.create(null);
        for (var i = 0; i < names.length; i++) wanted[String(names[i]).toLowerCase()] = true;
        var parts = rawParams(url.search);
        for (var pIndex = 0; pIndex < parts.length; pIndex++) {
            var name = safeDecode(parts[pIndex].name).toLowerCase();
            if (!wanted[name]) continue;
            var dest = decodeRedirectTarget(parts[pIndex].value);
            if (dest && !sameHref(dest, url.href)) return dest;
        }
        return null;
    }

    function isSearchPage(url) {
        var host = url.hostname.toLowerCase();
        var path = url.pathname;
        if (isHost(host, 'duckduckgo.com') && (path === '/' || /^\/html\/?$/i.test(path))) return true;
        if (/^\/search\/?$/i.test(path)) {
            if (isGoogleHost(host)) return true;
            if (isHost(host, 'bing.com') || isHost(host, 'yahoo.com') || isHost(host, 'yandex.com') ||
                isHost(host, 'yandex.ru') || isHost(host, 'kagi.com') || isHost(host, 'startpage.com') ||
                isHost(host, 'ecosia.org') || isHost(host, 'brave.com')) return true;
        }
        return false;
    }

    function allowGenericUnwrap(url) {
        if (isSearchPage(url)) return false;
        if (/(?:^|\/)(?:intent|share|sharer|dialog|compose)(?:\/|$)/i.test(url.pathname)) return false;
        return true;
    }

    function extractRedirect(url) {
        for (var i = 0; i < PROVIDERS.length; i++) {
            var provider = PROVIDERS[i];
            if (!provider.match(url) || !provider.redirects.length) continue;
            for (var r = 0; r < provider.redirects.length; r++) {
                var redirect = provider.redirects[r];
                if (redirect.when && !redirect.when(url)) continue;
                if (redirect.path && !redirect.path.test(url.pathname)) continue;
                var dest = redirect.extract ? redirect.extract(url) : firstHttpParam(url, redirect.params);
                if (dest && !sameHref(dest, url.href)) return dest;
            }
        }
        if (!allowGenericUnwrap(url)) return null;
        var generic = firstHttpParam(url, GENERIC_REDIRECT_PARAMS);
        if (generic) return generic;
        return opaqueEncodedParam(url);
    }

    // Arbitrary parameters are only unwrapped when the entire decoded value is
    // one http(s) URL (or gzip/zlib of one). Search fields, auth tokens, and
    // JWTs are skipped. JSON bodies and raw deflate are limited to known
    // redirect parameters, where a structured payload is expected.
    function opaqueEncodedParam(url) {
        var parts = rawParams(url.search);
        for (var i = 0; i < parts.length; i++) {
            var name = safeDecode(parts[i].name).toLowerCase();
            if (!name || GENERIC_REDIRECT_SET[name] || ENCODED_REDIRECT_DENY[name]) continue;
            if (name === 'q' || name === 'query' || name === 'search' || name === 'text' || name === 'term') continue;
            var value = parts[i].value;
            if (/%[0-9a-f]{2}/i.test(value)) {
                try { value = decodeURIComponent(value); } catch (e) { continue; }
            }
            var dest = tryEncodedRedirect(value, false, false, false);
            if (dest && !sameHref(dest, url.href)) return dest;
        }
        return null;
    }

    function isSensitiveHost(hostname) {
        var host = String(hostname || '').toLowerCase().replace(/\.$/, '');
        if (isHost(host, 'web.archive.org') || isHost(host, 'archive.is') || isHost(host, 'archive.ph') ||
            isHost(host, 'archive.today') || isHost(host, 'archive.md') || isHost(host, 'webcitation.org')) return true;
        if (isHost(host, 'accounts.google.com') || isHost(host, 'myaccount.google.com') || isHost(host, 'consent.google.com')) return true;
        if (isHost(host, 'login.microsoftonline.com') || isHost(host, 'login.live.com') || isHost(host, 'login.windows.net')) return true;
        if (isHost(host, 'appleid.apple.com') || isHost(host, 'id.apple.com')) return true;
        if (isHost(host, 'paypal.com') || isHost(host, 'stripe.com')) return true;
        if (isHost(host, 'hcaptcha.com') || isHost(host, 'recaptcha.net') || isHost(host, 'challenges.cloudflare.com')) return true;
        if (isHost(host, 'okta.com') || isHost(host, 'auth0.com') || isHost(host, 'duosecurity.com')) return true;
        if (/^(?:login|signin|signon|sso|oauth|auth|accounts|idp)\./i.test(host)) return true;
        return false;
    }

    function hasSensitiveQuery(url) {
        var keys = Object.create(null);
        var parts = rawParams(url.search);
        for (var i = 0; i < parts.length; i++) keys[safeDecode(parts[i].name).toLowerCase()] = true;
        if (keys.redirect_uri || keys.code_challenge || keys.client_secret || keys.samlrequest || keys.samlart) return true;
        if (keys.response_type && keys.client_id) return true;
        return false;
    }

    function isSensitive(url) {
        if (isSensitiveHost(url.hostname)) return true;
        if (SENSITIVE_PATH.test(url.pathname) || PAY_PATH.test(url.pathname)) return true;
        if (hasSensitiveQuery(url)) return true;
        return false;
    }

    function isTracking(rawName, regex) {
        if (!rawName || !regex) return false;
        var decoded = rawName;
        try {
            decoded = decodeURIComponent(rawName.replace(/\+/g, ' '));
        } catch (e) {
            decoded = rawName;
        }
        return regex.test(decoded) || regex.test(rawName);
    }

    function filterQuery(search, regex) {
        if (!search) return '';
        var body = search.charAt(0) === '?' ? search.slice(1) : search;
        if (!body) return '';
        var kept = [];
        var parts = body.split('&');
        for (var i = 0; i < parts.length; i++) {
            var part = parts[i];
            if (!part) continue;
            var eq = part.indexOf('=');
            var rawName = eq === -1 ? part : part.slice(0, eq);
            if (isTracking(rawName, regex)) continue;
            kept.push(part);
        }
        if (!kept.length) return '';
        return '?' + kept.join('&');
    }

    function cleanHash(hash, regex) {
        if (!hash || hash === '#') return '';
        var body = hash.slice(1);
        var q = body.indexOf('?');
        if (q !== -1) {
            var prefix = body.slice(0, q);
            var filtered = filterQuery(body.slice(q), regex);
            if (!prefix && !filtered) return '';
            return '#' + prefix + filtered;
        }
        if (body.indexOf('=') === -1) return hash;
        var flat = filterQuery(body, regex);
        if (!flat) return '';
        return '#' + flat.slice(1);
    }

    function originWithAuth(url) {
        var href = url.href;
        var start = (url.protocol + '//').length;
        var end = href.length;
        var slash = href.indexOf('/', start);
        var query = href.indexOf('?', start);
        var hash = href.indexOf('#', start);
        if (slash !== -1 && slash < end) end = slash;
        if (query !== -1 && query < end) end = query;
        if (hash !== -1 && hash < end) end = hash;
        return href.slice(0, end);
    }

    function buildUrl(url, pathname, search, hash) {
        var path = pathname || '/';
        if (path.charAt(0) !== '/') path = '/' + path;
        return originWithAuth(url) + path + (search || '') + (hash || '');
    }

    function stripTrackers(url) {
        var providers = applicableProviders(url);
        var regex = ruleFor(providers);
        var pathname = url.pathname || '/';
        var originalPath = pathname;
        for (var i = 0; i < providers.length; i++) {
            var rawRules = providers[i].rawRules;
            for (var r = 0; r < rawRules.length; r++) {
                rawRules[r].lastIndex = 0;
                pathname = pathname.replace(rawRules[r], '');
            }
        }
        // Only repair a path a raw rule actually rewrote. Other URLs keep
        // empty segments such as "//" instead of being treated as trackers.
        if (pathname !== originalPath && (!pathname || pathname.charAt(0) !== '/')) {
            pathname = '/' + (pathname || '');
        }
        return buildUrl(url, pathname, filterQuery(url.search, regex), cleanHash(url.hash, regex));
    }

    function cleanUrl(input, depth) {
        if (typeof input !== 'string' || !input) {
            return { href: input, changed: false, unwrapped: false, skipped: false, invalid: true };
        }
        var url;
        try {
            url = new URL(input);
        } catch (e) {
            return { href: input, changed: false, unwrapped: false, skipped: false, invalid: true };
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return { href: input, changed: false, unwrapped: false, skipped: true };
        }
        if (isSensitive(url)) {
            return { href: input, changed: false, unwrapped: false, skipped: true };
        }
        if ((depth || 0) < MAX_UNWRAP_DEPTH) {
            var dest = extractRedirect(url);
            if (dest) {
                var inner = cleanUrl(dest, (depth || 0) + 1);
                return {
                    href: inner.href,
                    changed: inner.href !== input,
                    unwrapped: true,
                    skipped: false
                };
            }
        }
        var stripped = stripTrackers(url);
        if (stripped === url.href) {
            return { href: input, changed: false, unwrapped: false, skipped: false };
        }
        return { href: stripped, changed: true, unwrapped: false, skipped: false };
    }

    function cleanHrefString(win, el, value) {
        if (typeof value !== 'string') return value;
        var trimmed = value.trim();
        if (!trimmed || trimmed.charAt(0) === '#') return value;
        if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return value;
        var base = win && win.location ? win.location.href : undefined;
        if (el && el.ownerDocument && el.ownerDocument.baseURI) base = el.ownerDocument.baseURI;
        var abs;
        try {
            abs = new URL(trimmed, base).href;
        } catch (e) {
            return value;
        }
        var cleaned = cleanUrl(abs);
        if (!cleaned.changed) return value;
        return cleaned.href;
    }

    function cleanAnchor(win, el) {
        if (!el || cleaning.has(el)) return;
        if (typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return;
        var raw = el.getAttribute('href');
        if (raw == null) return;
        var cleaned = cleanHrefString(win, el, raw);
        if (typeof cleaned !== 'string' || cleaned === raw) return;
        cleaning.add(el);
        try {
            el.setAttribute('href', cleaned);
        } finally {
            cleaning.delete(el);
        }
    }

    function cleanRoot(win, root) {
        if (!root) return;
        if (root.matches && root.matches('a[href], area[href]')) cleanAnchor(win, root);
        if (typeof root.querySelectorAll !== 'function') return;
        var nodes = root.querySelectorAll('a[href], area[href]');
        if (!nodes) return;
        if (typeof nodes.forEach === 'function') {
            nodes.forEach(function (node) { cleanAnchor(win, node); });
            return;
        }
        for (var i = 0; i < nodes.length; i++) cleanAnchor(win, nodes[i]);
    }

    function closestLink(node) {
        var current = node;
        if (current && current.nodeType !== 1 && current.parentElement) current = current.parentElement;
        if (!current) return null;
        if (typeof current.closest === 'function') return current.closest('a[href], area[href]');
        while (current) {
            if (current.matches && current.matches('a[href], area[href]')) return current;
            current = current.parentNode;
        }
        return null;
    }

    function handleMutations(win, mutations) {
        if (!mutations) return;
        for (var i = 0; i < mutations.length; i++) {
            var mutation = mutations[i];
            if (!mutation) continue;
            try {
                if (mutation.type === 'attributes') {
                    var target = mutation.target;
                    if (target && target.matches && target.matches('a[href], area[href]')) cleanAnchor(win, target);
                } else if (mutation.addedNodes) {
                    for (var n = 0; n < mutation.addedNodes.length; n++) {
                        var added = mutation.addedNodes[n];
                        if (added && added.nodeType === 1) cleanRoot(win, added);
                    }
                }
            } catch (e) {
                // Keep observing if one node fails.
            }
        }
    }

    function observeRoot(win, root) {
        if (!root || observedRoots.has(root)) return;
        cleanRoot(win, root);
        var Observer = win.MutationObserver;
        if (typeof Observer !== 'function') return;
        try {
            var observer = new Observer(function (mutations) { handleMutations(win, mutations); });
            observer.observe(root, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ['href']
            });
            observedRoots.add(root);
        } catch (e) {
            // Document may not be observable yet at document-start.
        }
    }

    function bindIntent(win) {
        var doc = win.document;
        if (!doc || typeof doc.addEventListener !== 'function') return;
        var handler = function (event) {
            if (!event) return;
            if (event.type === 'keydown' && event.key !== 'Enter') return;
            var el = closestLink(event.target);
            if (el) cleanAnchor(win, el);
        };
        var events = ['click', 'auxclick', 'mousedown', 'mouseup', 'pointerdown', 'contextmenu', 'keydown'];
        for (var i = 0; i < events.length; i++) doc.addEventListener(events[i], handler, true);
    }

    function hookAnchorProto(win, Ctor) {
        if (!Ctor || !Ctor.prototype) return;
        var proto = Ctor.prototype;
        var original = proto.setAttribute;
        if (typeof original === 'function' && !original.__clearTrackersHooked) {
            var wrappedSet = function (name, value) {
                if (typeof name === 'string' && name.toLowerCase() === 'href' && typeof value === 'string') {
                    var cleaned = cleanHrefString(win, this, value);
                    if (typeof cleaned === 'string') value = cleaned;
                }
                return original.call(this, name, value);
            };
            wrappedSet.__clearTrackersHooked = true;
            try { proto.setAttribute = wrappedSet; } catch (e) { /* prototype may be sealed */ }
        }
        var desc;
        try { desc = Object.getOwnPropertyDescriptor(proto, 'href'); } catch (e) { desc = null; }
        if (!desc || typeof desc.set !== 'function' || desc.set.__clearTrackersHooked) return;
        var origSet = desc.set;
        var setter = function (value) {
            var cleaned = typeof value === 'string' ? cleanHrefString(win, this, value) : value;
            return origSet.call(this, typeof cleaned === 'string' ? cleaned : value);
        };
        setter.__clearTrackersHooked = true;
        try {
            Object.defineProperty(proto, 'href', {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set: setter
            });
        } catch (e) { /* href setter may be non-configurable */ }
    }

    function hookShadow(win) {
        var ElementCtor = win.Element;
        if (!ElementCtor || !ElementCtor.prototype || typeof ElementCtor.prototype.attachShadow !== 'function') return;
        var original = ElementCtor.prototype.attachShadow;
        if (original.__clearTrackersHooked) return;
        var wrapped = function () {
            var shadow = original.apply(this, arguments);
            if (shadow) observeRoot(win, shadow);
            return shadow;
        };
        wrapped.__clearTrackersHooked = true;
        try { ElementCtor.prototype.attachShadow = wrapped; } catch (e) { /* ignore */ }
    }

    function cleanHistoryUrl(win, url) {
        var value = url;
        if (value && typeof value === 'object' && typeof value.href === 'string') value = value.href;
        if (typeof value !== 'string') return url;
        try {
            var abs = new URL(value, win.location.href).href;
            var cleaned = cleanUrl(abs);
            if (cleaned.changed) return cleaned.href;
        } catch (e) { /* keep the original history URL */ }
        return url;
    }

    function hookHistory(win) {
        var history = win.history;
        if (!history) return;
        var names = ['pushState', 'replaceState'];
        for (var i = 0; i < names.length; i++) {
            var name = names[i];
            var original = history[name];
            if (typeof original !== 'function' || original.__clearTrackersHooked) continue;
            if (name === 'replaceState') originalHistoryReplace.set(history, original);
            var wrapped = (function (orig) {
                return function () {
                    var args = Array.prototype.slice.call(arguments);
                    if (args.length >= 3 && args[2] != null) args[2] = cleanHistoryUrl(win, args[2]);
                    return orig.apply(this, args);
                };
            })(original);
            wrapped.__clearTrackersHooked = true;
            try { history[name] = wrapped; } catch (e) { /* ignore */ }
        }
    }

    function hookWindowOpen(win) {
        var original = win.open;
        if (typeof original !== 'function' || original.__clearTrackersHooked) return;
        var wrapped = function () {
            var args = Array.prototype.slice.call(arguments);
            if (typeof args[0] === 'string') {
                try {
                    var abs = new URL(args[0], win.location.href).href;
                    var cleaned = cleanUrl(abs);
                    if (cleaned.changed) args[0] = cleaned.href;
                } catch (e) { /* open the original URL */ }
            }
            return original.apply(this, args);
        };
        wrapped.__clearTrackersHooked = true;
        try { win.open = wrapped; } catch (e) { /* ignore */ }
    }

    function hookLocation(win) {
        var loc = win.location;
        if (!loc) return;
        var names = ['assign', 'replace'];
        for (var i = 0; i < names.length; i++) {
            (function (name) {
                var original = loc[name];
                if (typeof original !== 'function' || original.__clearTrackersHooked) return;
                var wrapped = function (url) {
                    var next = url;
                    if (typeof next === 'string') {
                        try {
                            var abs = new URL(next, loc.href).href;
                            var cleaned = cleanUrl(abs);
                            if (cleaned.changed) next = cleaned.href;
                        } catch (e) { /* navigate unchanged */ }
                    }
                    return original.call(loc, next);
                };
                wrapped.__clearTrackersHooked = true;
                try { loc[name] = wrapped; } catch (e) { /* location methods are often non-writable */ }
            })(names[i]);
        }
    }

    function applyLocation(win) {
        if (!win || !win.location || typeof win.location.href !== 'string') return null;
        var current = win.location.href;
        var result = cleanUrl(current);
        if (!result || !result.changed || result.href === current) return result;
        if (result.unwrapped) {
            win.location.replace(result.href);
            return result;
        }
        var nextUrl;
        var currentUrl;
        try {
            nextUrl = new URL(result.href);
            currentUrl = new URL(current);
        } catch (e) {
            win.location.replace(result.href);
            return result;
        }
        if (nextUrl.origin !== currentUrl.origin || !win.history || typeof win.history.replaceState !== 'function') {
            win.location.replace(result.href);
            return result;
        }
        var replace = originalHistoryReplace.get(win.history) || win.history.replaceState;
        replace.call(win.history, win.history.state, '', nextUrl.pathname + nextUrl.search + nextUrl.hash);
        return result;
    }

    function install(win) {
        if (!win || win.__clearTrackersInstalled) return;
        win.__clearTrackersInstalled = true;
        hookHistory(win);
        hookWindowOpen(win);
        hookLocation(win);
        hookAnchorProto(win, win.HTMLAnchorElement);
        hookAnchorProto(win, win.HTMLAreaElement);
        hookShadow(win);
        try { applyLocation(win); } catch (e) { /* location may be unreadable */ }
        var doc = win.document;
        if (!doc) return;
        try { observeRoot(win, doc.documentElement || doc); } catch (e) { /* DOM not ready */ }
        bindIntent(win);
        if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
            doc.addEventListener('DOMContentLoaded', function () {
                cleanRoot(win, doc.documentElement || doc);
            });
        }
    }

    return {
        cleanUrl: cleanUrl,
        install: install,
        applyLocation: applyLocation,
        version: '1.1.0'
    };
});
