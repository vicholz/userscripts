// ==UserScript==
// @name         Clear Trackers
// @namespace    https://github.com/vicholz/userscripts
// @version      1.0.0
// @description  Strip tracking parameters and unwrap URL-encoded http(s) redirects. Inspired by ClearURLs.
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
// Removes tracking query/hash parameters and follows URL-encoded http(s) redirects
// (Google /url, Facebook l.php, YouTube /redirect, Outlook SafeLinks, and similar).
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

    function decodeRedirectTarget(raw) {
        if (typeof raw !== 'string' || !raw) return null;
        var current = raw.trim();
        for (var i = 0; i < 3; i++) {
            var direct = acceptHttpUrl(current);
            if (direct) return direct;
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
        return acceptHttpUrl(current);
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
        return firstHttpParam(url, GENERIC_REDIRECT_PARAMS);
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
        version: '1.0.0'
    };
});
