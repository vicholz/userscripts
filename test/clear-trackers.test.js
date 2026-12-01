'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const scriptPath = path.join(__dirname, '..', 'ClearTrackers.user.js');
const api = require(scriptPath);

function clean(input) {
    return api.cleanUrl(input);
}

function hrefOf(input) {
    return clean(input).href;
}

describe('userscript metadata', function () {
    const source = fs.readFileSync(scriptPath, 'utf8');

    it('keeps the metadata block at the top of the file', function () {
        assert.equal(source.startsWith('// ==UserScript==\n'), true);
        assert.match(source, /@name\s+Clear Trackers/);
        assert.match(source, /@namespace\s+https:\/\/github\.com\/vicholz\/userscripts/);
        assert.match(source, /@author\s+Victor Holz/);
        assert.match(source, /@version\s+1\.1\.0/);
        assert.match(source, /@match\s+\*:\/\/\*\/\*/);
        assert.match(source, /@grant\s+none/);
        assert.match(source, /@run-at\s+document-start/);
        assert.match(source, /@downloadURL\s+https:\/\/github\.com\/vicholz\/userscripts\/raw\/master\/ClearTrackers\.user\.js/);
        assert.match(source, /@updateURL\s+https:\/\/github\.com\/vicholz\/userscripts\/raw\/master\/ClearTrackers\.user\.js/);
    });
});

describe('global tracker stripping', function () {
    it('removes common tracker ids and keeps ordinary parameters', function () {
        const input = [
            'https://shop.example/products/1?id=42',
            'utm_source=news',
            'utm_medium=email',
            'utm_campaign=spring',
            'utm_term=shoes',
            'utm_content=cta',
            'fbclid=FB',
            'gclid=GC',
            'gbraid=GB',
            'wbraid=WB',
            'msclkid=MS',
            'mc_cid=MC1',
            'mc_eid=MC2',
            'yclid=YC',
            '_hsenc=HS',
            '_hsmi=HSM',
            'igshid=IG',
            'si=SI',
            'spm=SPM',
            '_ga=GA1.2.1.1',
            '_gl=1abc',
            'gclsrc=aw',
            'srsltid=ABC',
            'ttclid=TT',
            'ref=keep'
        ].join('&');
        assert.equal(hrefOf(input), 'https://shop.example/products/1?id=42&ref=keep');
    });

    it('matches tracker names case-insensitively and preserves parameter order and encoding', function () {
        assert.equal(hrefOf('https://example.com/path?UTM_SOURCE=x&Id=1'), 'https://example.com/path?Id=1');
        assert.equal(hrefOf('https://example.com/path?name=a%20b&utm_source=x'), 'https://example.com/path?name=a%20b');
        assert.equal(hrefOf('https://example.com/path?name=a+b&fbclid=z'), 'https://example.com/path?name=a+b');
        assert.equal(hrefOf('https://example.com/path?id=1&utm_source=x&q=2'), 'https://example.com/path?id=1&q=2');
        assert.equal(hrefOf('https://example.com/path?flag&utm_source=x'), 'https://example.com/path?flag');
        assert.equal(hrefOf('https://example.com:8443/a?utm_source=x&b=1'), 'https://example.com:8443/a?b=1');
        assert.equal(hrefOf('https://user:pass@example.com/secret?utm_source=x'), 'https://user:pass@example.com/secret');
    });

    it('strips tracking parameters in fragments without dropping real anchors', function () {
        assert.equal(hrefOf('https://example.com/a?id=1&utm_medium=email#section'), 'https://example.com/a?id=1#section');
        assert.equal(hrefOf('https://example.com/a#section'), 'https://example.com/a#section');
        assert.equal(hrefOf('https://example.com/a?id=1#utm_source=news&s=2'), 'https://example.com/a?id=1#s=2');
        assert.equal(hrefOf('https://example.com/app#/route?utm_source=x&id=2'), 'https://example.com/app#/route?id=2');
        assert.equal(hrefOf('https://example.com/a#utm_source=x'), 'https://example.com/a');
    });

    it('is idempotent', function () {
        const input = 'https://example.com/a?id=1&fbclid=abc&utm_source=x#section';
        const once = clean(input);
        const twice = clean(once.href);
        assert.equal(once.href, 'https://example.com/a?id=1#section');
        assert.equal(once.changed, true);
        assert.equal(twice.href, once.href);
        assert.equal(twice.changed, false);
        assert.equal(clean('https://example.com/a?id=1').changed, false);
    });

    it('does not strip ambiguous names on unrelated sites', function () {
        assert.equal(hrefOf('https://example.com/a?tag=keep&ref=keep&hash=keep&fbclid=1'), 'https://example.com/a?tag=keep&ref=keep&hash=keep');
        assert.equal(hrefOf('https://example.com/ref=keep?utm_source=x'), 'https://example.com/ref=keep');
        assert.equal(clean('https://example.com/foo//bar').changed, false);
        assert.equal(hrefOf('https://example.com/foo//bar?utm_source=x'), 'https://example.com/foo//bar');
        assert.equal(hrefOf('https://www.amazon.com/foo//bar/ref=sr_1?k=1'), 'https://www.amazon.com/foo//bar?k=1');
        assert.equal(hrefOf('https://example.com/blog/login-systems?utm_source=x'), 'https://example.com/blog/login-systems');
        assert.equal(hrefOf('https://example.com/authors/jane?utm_source=x'), 'https://example.com/authors/jane');
        assert.equal(hrefOf('https://example.com/payload?utm_source=x&id=1'), 'https://example.com/payload?id=1');
    });
});

describe('provider rules and raw path rules', function () {
    it('cleans Amazon affiliate paths and query ids without dropping the product search', function () {
        assert.equal(
            hrefOf('https://www.amazon.com/Some-Product/dp/B000TEST/ref=sr_1_1?keywords=widget&qid=123&sr=8-1&tag=affiliate-20&psc=1'),
            'https://www.amazon.com/Some-Product/dp/B000TEST?keywords=widget&psc=1'
        );
        assert.equal(
            hrefOf('https://www.amazon.co.uk/dp/B000TEST/ref=as_li_tl?tag=foo-21&linkCode=as2'),
            'https://www.amazon.co.uk/dp/B000TEST'
        );
        assert.equal(
            hrefOf('https://www.amazon.com/dp/B000TEST?pf_rd_r=abc&pd_rd_w=xyz&th=1'),
            'https://www.amazon.com/dp/B000TEST?th=1'
        );
    });

    it('does not apply a provider ruleset to a lookalike host', function () {
        assert.equal(
            hrefOf('https://notamazon.com/dp/B000/ref=sr_1_1?tag=keep&qid=1&utm_source=x'),
            'https://notamazon.com/dp/B000/ref=sr_1_1?tag=keep&qid=1'
        );
        assert.equal(hrefOf('https://amazon.evil.com/dp/1?tag=abc&fbclid=z'), 'https://amazon.evil.com/dp/1?tag=abc');
        assert.equal(hrefOf('https://mygoogle.example/search?q=cats&ved=1&utm_source=x'), 'https://mygoogle.example/search?q=cats&ved=1');
    });

    it('leaves Amazon message-us parameters in place except global trackers', function () {
        assert.equal(
            hrefOf('https://www.amazon.com/message-us?ref_=nav&qid=1&utm_source=x'),
            'https://www.amazon.com/message-us?ref_=nav&qid=1'
        );
    });

    it('cleans YouTube share parameters and keeps the timestamp', function () {
        assert.equal(
            hrefOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s&si=abc&feature=share&utm_source=share'),
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s'
        );
        assert.equal(hrefOf('https://youtu.be/dQw4w9WgXcQ?si=abc&feature=share'), 'https://youtu.be/dQw4w9WgXcQ');
    });

    it('cleans Google result-page trackers and keeps the query', function () {
        assert.equal(
            hrefOf('https://www.google.com/search?q=cats&hl=en&ved=ABC&ei=XYZ&oq=cats&gs_l=abc&utm_source=chrome&sxsrf=TOKEN'),
            'https://www.google.com/search?q=cats&hl=en'
        );
        const target = encodeURIComponent('https://example.com/land');
        const searched = clean('https://www.google.com/search?q=' + target + '&ved=1');
        assert.equal(searched.unwrapped, false);
        assert.equal(searched.href, 'https://www.google.com/search?q=' + target);
    });

    it('does not unwrap a url= parameter on a search results page', function () {
        const href = 'https://www.google.com/search?q=cats&url=' +
            encodeURIComponent('https://example.com/a?utm_source=x') + '&ved=1';
        const result = clean(href);
        assert.equal(result.unwrapped, false);
        assert.match(result.href, /[?&]q=cats(?:&|$)/);
        assert.match(result.href, /[?&]url=/);
        assert.match(result.href, /utm_source/);
        assert.doesNotMatch(result.href, /(?:^|[?&])ved=/);
    });

    it('cleans Facebook, X, Reddit, eBay, AliExpress, TikTok, LinkedIn, and IMDb links', function () {
        assert.equal(
            hrefOf('https://www.facebook.com/story.php?story_fbid=1&id=2&eav=abc&utm_source=x'),
            'https://www.facebook.com/story.php?story_fbid=1&id=2'
        );
        assert.equal(
            hrefOf('https://x.com/alice/status/1?s=20&t=abcdef&ref_src=twsrc%5Etfw&utm_source=twitter'),
            'https://x.com/alice/status/1'
        );
        assert.equal(
            hrefOf('https://www.reddit.com/r/test/comments/abc/title/?share_id=xyz&ref_campaign=c&utm_source=share&rdt=1'),
            'https://www.reddit.com/r/test/comments/abc/title/'
        );
        assert.equal(
            hrefOf('https://www.ebay.com/itm/123456?_trkparms=abc&_trksid=p1&hash=item999&mkcid=1&mkevt=1'),
            'https://www.ebay.com/itm/123456'
        );
        assert.equal(
            hrefOf('https://www.aliexpress.com/item/100500.html?spm=a2g0o.detail.1&algo_pvid=AAA&algo_expid=BBB&aff_trace_key=CCC&scm=1007&gps-id=1&terminal_id=xyz&sku=keep'),
            'https://www.aliexpress.com/item/100500.html?sku=keep'
        );
        assert.equal(
            hrefOf('https://www.tiktok.com/@user/video/123?_r=1&u_code=abc&share_app_id=1233&ttclid=xyz&is_from_webapp=v1&sender_device=pc'),
            'https://www.tiktok.com/@user/video/123'
        );
        assert.equal(
            hrefOf('https://www.linkedin.com/posts/example?trk=public_post&utm_source=share&lipi=abc'),
            'https://www.linkedin.com/posts/example'
        );
        assert.equal(
            hrefOf('https://www.imdb.com/title/tt0137523/?ref_=nv_sr_srsg_0&utm_source=x'),
            'https://www.imdb.com/title/tt0137523/'
        );
    });

    it('keeps Facebook share-dialog parameters that an exception protects', function () {
        const shared = encodeURIComponent('https://example.com/');
        const input = 'https://www.facebook.com/sharer/sharer.php?u=' + shared + '&eav=abc&utm_source=share';
        const result = clean(input);
        assert.equal(result.unwrapped, false);
        assert.equal(result.href, 'https://www.facebook.com/sharer/sharer.php?u=' + shared + '&eav=abc');
    });

    it('does not unwrap a tweet composer', function () {
        const inner = encodeURIComponent('https://example.com/a?utm_source=x');
        const input = 'https://twitter.com/intent/tweet?text=hi&url=' + inner + '&utm_campaign=share';
        const result = clean(input);
        assert.equal(result.unwrapped, false);
        assert.equal(result.href, 'https://twitter.com/intent/tweet?text=hi&url=' + inner);
    });
});

describe('redirect unwrapping', function () {
    const destination = 'https://example.com/land?utm_source=z&id=3';
    const cleanedDestination = 'https://example.com/land?id=3';
    const genericParams = ['url', 'u', 'redir', 'redirect', 'redirect_url', 'target', 'dest', 'destination', 'goto', 'next', 'link', 'out'];

    it('unwraps generic encoded redirect parameters and strips the destination', function () {
        for (const param of genericParams) {
            const input = 'https://bounce.example/go?' + param + '=' + encodeURIComponent(destination);
            assert.equal(hrefOf(input), cleanedDestination, param);
            assert.equal(clean(input).unwrapped, true, param);
        }
    });

    it('does not treat a bare q= parameter as a redirect', function () {
        const input = 'https://bounce.example/go?q=' + encodeURIComponent(destination);
        const result = clean(input);
        assert.equal(result.unwrapped, false);
        assert.equal(result.href, input);
    });

    it('unwraps known redirectors', function () {
        const cases = [
            ['https://www.google.com/url?q=' + encodeURIComponent(destination) + '&sa=D&usg=TRACK', cleanedDestination],
            ['https://www.google.co.uk/url?sa=t&url=' + encodeURIComponent('https://example.com/uk?gclid=1&x=1'), 'https://example.com/uk?x=1'],
            ['https://www.google.com/amp/s/example.com/news/story?utm_source=amp&usqp=mq331', 'https://example.com/news/story'],
            ['https://l.facebook.com/l.php?u=' + encodeURIComponent(destination) + '&h=AT0', cleanedDestination],
            ['https://lm.facebook.com/l.php?u=' + encodeURIComponent('https://example.com/m?fbclid=zzz&k=1'), 'https://example.com/m?k=1'],
            ['https://l.instagram.com/?u=' + encodeURIComponent('https://example.com/ig?igshid=abc&id=1'), 'https://example.com/ig?id=1'],
            ['https://www.youtube.com/redirect?event=video_description&redir_token=TOKEN&q=' + encodeURIComponent('https://example.org/docs?utm_medium=yt&page=1') + '&v=abc', 'https://example.org/docs?page=1'],
            ['https://out.reddit.com/t3_abc?url=' + encodeURIComponent('https://example.org/post?utm_source=reddit&ok=1') + '&token=xyz', 'https://example.org/post?ok=1'],
            ['https://click.redditmail.com/cl/xyz?url=' + encodeURIComponent('https://example.com/m?utm_source=rd&id=2'), 'https://example.com/m?id=2'],
            ['https://nam10.safelinks.protection.outlook.com/?url=' + encodeURIComponent('https://example.org/promo?utm_source=outlook&item=4') + '&data=05%7C01&sdata=ABC&reserved=0', 'https://example.org/promo?item=4'],
            ['https://slack-redir.net/link?url=' + encodeURIComponent('https://example.org/a?spm=1&b=2'), 'https://example.org/a?b=2'],
            ['https://discord.com/safety/check?url=' + encodeURIComponent('https://example.org/inv?fbclid=zzz&k=1'), 'https://example.org/inv?k=1'],
            ['https://www.linkedin.com/safety/go?url=' + encodeURIComponent('https://jobs.example/role?utm_source=li&id=3') + '&trk=flagship', 'https://jobs.example/role?id=3'],
            ['https://rover.ebay.com/rover/1/711-53200-19255-0/1?mpre=' + encodeURIComponent('https://www.ebay.com/itm/123?_trkparms=abc&hash=item1') + '&campid=9', 'https://www.ebay.com/itm/123'],
            ['https://steamcommunity.com/linkfilter/?url=' + encodeURIComponent('https://example.com/mod?utm_source=steam&id=9'), 'https://example.com/mod?id=9'],
            ['https://t.umblr.com/redirect?z=' + encodeURIComponent('https://example.com/post?utm_source=tmblr&id=1') + '&t=abc', 'https://example.com/post?id=1'],
            ['https://href.li/?https://example.com/a?utm_source=href', 'https://example.com/a']
        ];
        for (const [input, expected] of cases) {
            assert.equal(hrefOf(input), expected, input);
        }
    });

    it('decodes a twice-encoded destination and strips its trackers', function () {
        const once = encodeURIComponent('https://example.com/land?fbclid=abc&ok=1');
        const twice = encodeURIComponent(once);
        assert.equal(hrefOf('https://bounce.example/r?redirect=' + twice), 'https://example.com/land?ok=1');
    });

    it('unwraps nested redirectors down to the cleaned destination', function () {
        const dest = 'https://example.com/welcome?utm_source=promo&fbclid=abc&id=7';
        const google = 'https://www.google.com/url?q=' + encodeURIComponent(dest) + '&sa=D&usg=TRACK';
        const facebook = 'https://l.facebook.com/l.php?u=' + encodeURIComponent(google) + '&h=AT0';
        const result = clean(facebook);
        assert.equal(result.unwrapped, true);
        assert.equal(result.href, 'https://example.com/welcome?id=7');
        assert.equal(clean(result.href).changed, false);
    });

    it('stops after the depth limit', function () {
        const finalUrl = 'https://example.com/final?utm_source=x&id=1';
        function wrap(url, layers) {
            let current = url;
            for (let i = 0; i < layers; i++) {
                current = 'https://redir.example/r/' + i + '?url=' + encodeURIComponent(current);
            }
            return current;
        }
        assert.equal(hrefOf(wrap(finalUrl, 5)), 'https://example.com/final?id=1');
        const partial = clean(wrap(finalUrl, 6));
        assert.equal(partial.unwrapped, true);
        assert.notEqual(partial.href, 'https://example.com/final?id=1');
        assert.match(partial.href, /^https:\/\/redir\.example\/r\//);
    });

    it('does not follow javascript, data, or credentialed targets', function () {
        const javascriptParam = 'https://bounce.example/go?id=1&url=' + encodeURIComponent('javascript:alert(1)');
        const dataParam = 'https://bounce.example/go?url=' + encodeURIComponent('data:text/html,hi') + '&id=1';
        const scriptCase = 'https://www.google.com/url?q=' + encodeURIComponent('JavaScript:alert(1)') + '&sa=D';
        const credentialed = 'https://bounce.example/go?url=' + encodeURIComponent('https://user:pass@example.com/secret');
        assert.equal(clean(javascriptParam).unwrapped, false);
        assert.equal(hrefOf(javascriptParam), javascriptParam);
        assert.equal(clean(dataParam).unwrapped, false);
        assert.equal(hrefOf(dataParam), dataParam);
        const blocked = clean(scriptCase);
        assert.equal(blocked.unwrapped, false);
        assert.equal(blocked.href, 'https://www.google.com/url?q=' + encodeURIComponent('JavaScript:alert(1)'));
        assert.equal(clean(credentialed).unwrapped, false);
        assert.match(hrefOf(credentialed), /^https:\/\/bounce\.example\//);
    });
});

describe('safety exceptions', function () {
    it('leaves non-http schemes and invalid input alone', function () {
        assert.equal(clean('javascript:alert(1)').href, 'javascript:alert(1)');
        assert.equal(clean('JavaScript:alert(1)').skipped, true);
        assert.equal(clean('data:text/html,hi').href, 'data:text/html,hi');
        assert.equal(clean('not a url').invalid, true);
        assert.equal(clean('').invalid, true);
        assert.doesNotThrow(function () { clean('https://example.com/%E0%A4%A?utm_source=x'); });
    });

    it('does not strip or unwrap OAuth, login, payment, captcha, or archive URLs', function () {
        const samples = [
            'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=' + encodeURIComponent('https://app.example/cb') + '&response_type=code&utm_source=app',
            'https://idp.example.com/special?client_id=abc&redirect_uri=' + encodeURIComponent('https://app.example/cb') + '&response_type=code&state=xyz&utm_source=app',
            'https://example.com/login?next=' + encodeURIComponent('https://example.com/home') + '&utm_source=x',
            'https://example.com/checkout?utm_source=x&item=1',
            'https://www.paypal.com/checkoutnow?utm_source=x&token=EC-1',
            'https://www.google.com/recaptcha/api2/anchor?k=abc&utm_source=x',
            'https://web.archive.org/web/20200101120000/https://example.com/?utm_source=x',
            'https://web.archive.org/save/https://example.com?utm_source=x',
            'https://archive.ph/abc?utm_source=x'
        ];
        for (const sample of samples) {
            const result = clean(sample);
            assert.equal(result.skipped, true, sample);
            assert.equal(result.unwrapped, false, sample);
            assert.equal(result.href, sample, sample);
        }
    });

    it('still redirects a bounce link at an OAuth URL without altering that URL', function () {
        const oauth = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=' +
            encodeURIComponent('https://app.example/cb') + '&response_type=code';
        const input = 'https://l.facebook.com/l.php?u=' + encodeURIComponent(oauth);
        const result = clean(input);
        assert.equal(result.unwrapped, true);
        assert.equal(result.href, oauth);
    });

    it('unwraps a Bing click wrapper whose u parameter is an a1-prefixed base64 URL', function () {
        const input = 'https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS8&ntb=1';
        const result = clean(input);
        assert.equal(result.unwrapped, true);
        assert.equal(result.href, 'https://example.com/');
    });
});

describe('base64 and compressed redirects', function () {
    const zlib = require('zlib');
    const tracked = 'https://example.com/land?utm_source=z&id=3';
    const cleaned = 'https://example.com/land?id=3';
    const plusTracked = 'https://ex.am/a?utm_source=z&id=~a';
    const plusCleaned = 'https://ex.am/a?id=~a';

    function standard(value) {
        return Buffer.from(value).toString('base64');
    }

    function urlSafe(value, pad) {
        const text = Buffer.isBuffer(value) ? value.toString('base64') : standard(value);
        const safe = text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        if (!pad) return safe;
        return safe + '='.repeat((4 - (safe.length % 4)) % 4);
    }

    function wrapped(param, encoded) {
        return 'https://bounce.example/r?' + param + '=' + encoded;
    }

    it('unwraps standard base64 redirect URLs and strips trackers from the destination', function () {
        const encoded = standard(tracked);
        const result = clean(wrapped('redirect', encodeURIComponent(encoded)));
        assert.equal(result.unwrapped, true);
        assert.equal(result.href, cleaned);

        const withPlus = standard(plusTracked);
        assert.match(withPlus, /\+/);
        assert.match(withPlus, /=/);
        assert.equal(hrefOf(wrapped('url', encodeURIComponent(withPlus))), plusCleaned);

        const withSlash = standard('https://example.com/xx1?utm_source=z&id=1');
        assert.match(withSlash, /\//);
        assert.equal(hrefOf(wrapped('dest', encodeURIComponent(withSlash))), 'https://example.com/xx1?id=1');
    });

    it('unwraps URL-safe base64 with and without padding', function () {
        const padded = urlSafe(plusTracked, true);
        const bare = urlSafe(plusTracked, false);
        assert.match(padded, /-/);
        assert.match(padded, /=$/);
        assert.doesNotMatch(bare, /=/);
        assert.equal(hrefOf(wrapped('redirect_url', padded)), plusCleaned);
        assert.equal(hrefOf(wrapped('dest', bare)), plusCleaned);
        assert.equal(hrefOf(wrapped('target', urlSafe(tracked, false))), cleaned);
    });

    it('unwraps gzip, zlib, and raw-deflate payloads and strips destination trackers', function () {
        const cases = [
            ['gzip', zlib.gzipSync(tracked)],
            ['zlib-78-01', zlib.deflateSync(tracked, { level: 0 })],
            ['zlib-78-5e', zlib.deflateSync(tracked, { level: 2 })],
            ['zlib-78-9c', zlib.deflateSync(tracked, { level: 6 })],
            ['zlib-78-da', zlib.deflateSync(tracked, { level: 9 })],
            ['raw', zlib.deflateRawSync(tracked)]
        ];
        const magic = {
            gzip: [0x1f, 0x8b],
            'zlib-78-01': [0x78, 0x01],
            'zlib-78-5e': [0x78, 0x5e],
            'zlib-78-9c': [0x78, 0x9c],
            'zlib-78-da': [0x78, 0xda]
        };
        for (const [label, bytes] of cases) {
            if (magic[label]) {
                assert.equal(bytes[0], magic[label][0], label);
                assert.equal(bytes[1], magic[label][1], label);
            }
            const result = clean(wrapped('redirect', encodeURIComponent(bytes.toString('base64'))));
            assert.equal(result.unwrapped, true, label);
            assert.equal(result.href, cleaned, label);
            const safe = clean(wrapped('url', urlSafe(bytes, false)));
            assert.equal(safe.href, cleaned, label + ' url-safe');
        }
    });

    it('reads a simple JSON redirect payload from a known redirect parameter', function () {
        const payload = JSON.stringify({ url: 'https://example.com/a?utm_source=n&id=2', note: 'go' });
        const result = clean(wrapped('redirect', urlSafe(payload, false)));
        assert.equal(result.unwrapped, true);
        assert.equal(result.href, 'https://example.com/a?id=2');
    });

    it('can unwrap a non-redirect parameter when the whole value is a base64 http URL', function () {
        const input = 'https://news.example/story?cmp=' + urlSafe('https://example.com/a?fbclid=1&x=1', false);
        assert.equal(hrefOf(input), 'https://example.com/a?x=1');
        const json = urlSafe(JSON.stringify({ url: 'https://example.com/a' }), false);
        const opaqueJson = clean('https://news.example/story?blob=' + json);
        assert.equal(opaqueJson.unwrapped, false);
    });

    it('does not treat JWTs, OAuth state, random base64, or non-http schemes as redirects', function () {
        const header = Buffer.from('{"alg":"none"}').toString('base64url');
        const secret = Buffer.from('https://example.com/secret?utm_source=j').toString('base64url');
        const jwt = header + '.' + secret + '.sig';
        const jwtUrl = clean('https://example.com/p?url=' + jwt);
        assert.equal(jwtUrl.unwrapped, false);
        assert.ok(jwtUrl.href.includes(jwt));

        const state = urlSafe('https://example.com/cb?utm_source=x', false);
        const stateUrl = 'https://example.com/app?state=' + state + '&id=1';
        assert.equal(clean(stateUrl).href, stateUrl);
        assert.equal(clean(stateUrl).unwrapped, false);

        const random = urlSafe('this is not a url at all!!', false);
        const randomUrl = 'https://example.com/p?blob=' + random + '&id=1';
        assert.equal(clean(randomUrl).href, randomUrl);

        assert.equal(clean(wrapped('url', urlSafe('javascript:alert(1)', false))).unwrapped, false);
        assert.equal(clean(wrapped('url', urlSafe('data:text/html,hi', false))).unwrapped, false);
        assert.equal(clean(wrapped('url', urlSafe('https://user:pass@example.com/secret', false))).unwrapped, false);

        const noise = urlSafe('not-a-url-token-value', false);
        const bingNoise = clean('https://www.bing.com/ck/a?u=' + noise + '&ntb=1');
        assert.equal(bingNoise.unwrapped, false);
    });

    it('rejects oversized, corrupt, and bomb-like compressed values', function () {
        const huge = 'A'.repeat(9000);
        const oversized = clean(wrapped('redirect', huge));
        assert.equal(oversized.unwrapped, false);
        assert.equal(oversized.href, wrapped('redirect', huge));

        const corrupt = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
        assert.equal(clean(wrapped('url', corrupt.toString('base64url'))).unwrapped, false);

        const tampered = zlib.gzipSync(Buffer.from(tracked));
        tampered[tampered.length - 5] ^= 0xff;
        assert.equal(clean(wrapped('url', tampered.toString('base64url'))).unwrapped, false);

        const bomb = zlib.gzipSync(Buffer.alloc(300000, 0x41));
        const started = Date.now();
        const result = clean(wrapped('redirect', bomb.toString('base64url')));
        assert.equal(result.unwrapped, false);
        assert.ok(Date.now() - started < 2000);
    });
});

describe('DOM and history integration', function () {
    function createWindow(href) {
        const location = {
            replaceCalls: [],
            assignCalls: []
        };
        function sync(next, base) {
            const parsed = new URL(next, base || location.href || href);
            location.href = parsed.href;
            location.origin = parsed.origin;
            location.protocol = parsed.protocol;
            location.host = parsed.host;
            location.hostname = parsed.hostname;
            location.pathname = parsed.pathname;
            location.search = parsed.search;
            location.hash = parsed.hash;
        }
        sync(href, href);

        location.replace = function (next) {
            location.replaceCalls.push(next);
            sync(next);
        };
        location.assign = function (next) {
            location.assignCalls.push(next);
            sync(next);
        };

        const history = {
            state: null,
            calls: [],
            pushState(state, title, url) {
                this.state = state;
                this.calls.push({ method: 'push', state: state, title: title, url: url });
                if (typeof url === 'string') sync(url);
            },
            replaceState(state, title, url) {
                this.state = state;
                this.calls.push({ method: 'replace', state: state, title: title, url: url });
                if (typeof url === 'string') sync(url);
            }
        };

        const listeners = [];
        const document = {
            readyState: 'complete',
            nodeType: 9,
            listeners: listeners,
            observers: [],
            addEventListener(type, fn) { listeners.push({ type: type, fn: fn }); },
            dispatch(type, target, extra) {
                const event = Object.assign({ type: type, target: target }, extra || {});
                for (const listener of listeners) {
                    if (listener.type === type) listener.fn(event);
                }
            }
        };
        Object.defineProperty(document, 'baseURI', {
            get() { return location.href; }
        });

        function FakeMutationObserver(callback) {
            this.callback = callback;
            this.active = false;
        }
        FakeMutationObserver.prototype.observe = function () {
            this.active = true;
            document.observers.push(this);
        };
        FakeMutationObserver.prototype.disconnect = function () {
            this.active = false;
        };
        function emit(records) {
            for (const observer of document.observers) {
                if (observer.active) observer.callback(records);
            }
        }

        function storageSetAttribute(name, value) {
            this.attributes.set(String(name).toLowerCase(), String(value));
            emit([{ type: 'attributes', attributeName: String(name).toLowerCase(), target: this, addedNodes: [] }]);
        }

        const win = {
            location: location,
            history: history,
            document: document,
            openCalls: [],
            open() { win.openCalls.push(Array.from(arguments)); return null; },
            MutationObserver: FakeMutationObserver,
            HTMLAnchorElement: function HTMLAnchorElement() {},
            HTMLAreaElement: function HTMLAreaElement() {}
        };
        win.HTMLAnchorElement.prototype.setAttribute = storageSetAttribute;
        win.HTMLAreaElement.prototype.setAttribute = storageSetAttribute;

        class FakeElement {
            constructor(tag) {
                this.tagName = tag.toUpperCase();
                this.attributes = new Map();
                this.childNodes = [];
                this.parentNode = null;
                this.ownerDocument = document;
                this.nodeType = 1;
            }
            get children() {
                return this.childNodes.filter(node => node.nodeType === 1);
            }
            getAttribute(name) {
                const key = String(name).toLowerCase();
                return this.attributes.has(key) ? this.attributes.get(key) : null;
            }
            setAttribute(name, value) {
                const ctor = this.tagName === 'AREA' ? win.HTMLAreaElement : (this.tagName === 'A' ? win.HTMLAnchorElement : null);
                if (!ctor) {
                    this.attributes.set(String(name).toLowerCase(), String(value));
                    return;
                }
                ctor.prototype.setAttribute.call(this, name, value);
            }
            matches(selector) {
                return selector.split(',').some(part => {
                    const match = /^([a-z0-9]+)(?:\[([a-z0-9_-]+)\])?$/i.exec(part.trim());
                    if (!match) return false;
                    if (this.tagName.toLowerCase() !== match[1].toLowerCase()) return false;
                    if (match[2] && !this.attributes.has(match[2].toLowerCase())) return false;
                    return true;
                });
            }
            closest(selector) {
                let node = this;
                while (node) {
                    if (node.matches && node.matches(selector)) return node;
                    node = node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null;
                }
                return null;
            }
            querySelectorAll(selector) {
                const found = [];
                const walk = node => {
                    for (const child of node.childNodes) {
                        if (child.nodeType !== 1) continue;
                        if (child.matches(selector)) found.push(child);
                        walk(child);
                    }
                };
                walk(this);
                return found;
            }
            appendChild(child) {
                child.parentNode = this;
                this.childNodes.push(child);
                emit([{ type: 'childList', addedNodes: [child], target: this }]);
                return child;
            }
        }

        const root = new FakeElement('html');
        const body = new FakeElement('body');
        root.appendChild(body);
        document.documentElement = root;
        document.body = body;
        document.createElement = function (tag) { return new FakeElement(tag); };
        win.FakeElement = FakeElement;
        return win;
    }

    function element(win, tag, href) {
        const el = new win.FakeElement(tag);
        if (href != null) el.attributes.set('href', href);
        return el;
    }

    it('rewrites the current URL with replaceState and cleans links', function () {
        const win = createWindow('https://news.example/story?utm_source=tw&id=5');
        const shop = element(win, 'a', 'https://shop.example/p?id=1&fbclid=abc');
        const local = element(win, 'a', '/local?utm_medium=email&x=1');
        const plain = element(win, 'a', '/plain');
        const hash = element(win, 'a', '#section');
        const script = element(win, 'a', 'javascript:alert(1)');
        const mail = element(win, 'a', 'mailto:a@b.c');
        const area = element(win, 'area', 'https://shop.example/a?gclid=1&y=2');
        for (const node of [shop, local, plain, hash, script, mail, area]) win.document.body.appendChild(node);

        api.install(win);

        assert.equal(win.location.href, 'https://news.example/story?id=5');
        assert.equal(win.location.replaceCalls.length, 0);
        assert.equal(win.history.calls.length, 1);
        assert.equal(win.history.calls[0].method, 'replace');
        assert.equal(win.history.calls[0].url, '/story?id=5');
        assert.equal(shop.getAttribute('href'), 'https://shop.example/p?id=1');
        assert.equal(local.getAttribute('href'), 'https://news.example/local?x=1');
        assert.equal(plain.getAttribute('href'), '/plain');
        assert.equal(hash.getAttribute('href'), '#section');
        assert.equal(script.getAttribute('href'), 'javascript:alert(1)');
        assert.equal(mail.getAttribute('href'), 'mailto:a@b.c');
        assert.equal(area.getAttribute('href'), 'https://shop.example/a?y=2');

        api.applyLocation(win);
        assert.equal(win.history.calls.length, 1);
    });

    it('replaces the document when the opened URL is a redirector, including a same-origin one', function () {
        const dest = 'https://example.com/a?utm_source=fb&id=4';
        const win = createWindow('https://l.facebook.com/l.php?u=' + encodeURIComponent(dest) + '&h=AT');
        api.install(win);
        assert.deepEqual(win.location.replaceCalls, ['https://example.com/a?id=4']);
        assert.equal(win.history.calls.length, 0);

        const search = createWindow('https://www.google.com/url?q=' + encodeURIComponent('https://www.google.com/search?q=cats&ved=xxx'));
        api.install(search);
        assert.equal(search.location.replaceCalls.length, 1);
        assert.equal(search.location.replaceCalls[0], 'https://www.google.com/search?q=cats');
        assert.equal(search.history.calls.length, 0);
    });

    it('does not touch history when the current URL is already clean', function () {
        const win = createWindow('https://example.com/a?id=1');
        api.install(win);
        assert.equal(win.history.calls.length, 0);
        assert.equal(win.location.replaceCalls.length, 0);
    });

    it('cleans links added later, href writes, and click-time rewrites', function () {
        const win = createWindow('https://example.com/');
        api.install(win);

        const added = element(win, 'a', 'https://example.com/n?spm=1&z=2');
        win.document.body.appendChild(added);
        assert.equal(added.getAttribute('href'), 'https://example.com/n?z=2');

        const block = win.document.createElement('div');
        const nested = element(win, 'a', 'https://example.com/nested?fbclid=1&ok=1');
        block.appendChild(nested);
        win.document.body.appendChild(block);
        assert.equal(nested.getAttribute('href'), 'https://example.com/nested?ok=1');

        added.setAttribute('href', 'https://example.com/z?utm_source=a&id=4');
        assert.equal(added.getAttribute('href'), 'https://example.com/z?id=4');
        added.setAttribute('title', 'hello');
        assert.equal(added.getAttribute('title'), 'hello');

        for (const type of ['click', 'auxclick', 'mousedown', 'contextmenu']) {
            added.attributes.set('href', 'https://example.com/z?gclid=1&id=4');
            win.document.dispatch(type, added);
            assert.equal(added.getAttribute('href'), 'https://example.com/z?id=4', type);
        }

        added.attributes.set('href', 'https://example.com/z?utm_source=key&id=8');
        win.document.dispatch('keydown', added, { key: 'Enter' });
        assert.equal(added.getAttribute('href'), 'https://example.com/z?id=8');
        added.attributes.set('href', 'https://example.com/z?utm_source=key&id=8');
        win.document.dispatch('keydown', added, { key: 'a' });
        assert.equal(added.getAttribute('href'), 'https://example.com/z?utm_source=key&id=8');
    });

    it('cleans links that appear before DOMContentLoaded when no observer is available', function () {
        const win = createWindow('https://example.com/');
        win.document.readyState = 'loading';
        win.MutationObserver = undefined;
        api.install(win);
        const late = element(win, 'a', 'https://example.com/late?utm_source=x&id=1');
        win.document.body.childNodes.push(late);
        late.parentNode = win.document.body;
        assert.equal(late.getAttribute('href'), 'https://example.com/late?utm_source=x&id=1');
        win.document.dispatch('DOMContentLoaded');
        assert.equal(late.getAttribute('href'), 'https://example.com/late?id=1');
    });

    it('cleans history.pushState, history.replaceState, and window.open', function () {
        const win = createWindow('https://example.com/a?id=1');
        api.install(win);
        win.history.pushState({ n: 1 }, '', '/next?fbclid=9&p=1');
        const pushed = win.history.calls[win.history.calls.length - 1];
        assert.equal(pushed.method, 'push');
        assert.equal(pushed.state.n, 1);
        assert.equal(pushed.url, 'https://example.com/next?p=1');

        win.history.replaceState({ n: 2 }, 'title');
        const replaced = win.history.calls[win.history.calls.length - 1];
        assert.equal(replaced.method, 'replace');
        assert.equal(replaced.url, undefined);
        assert.equal(replaced.state.n, 2);

        win.open('https://shop.example/p?id=1&fbclid=abc', '_blank');
        assert.deepEqual(win.openCalls[0], ['https://shop.example/p?id=1', '_blank']);
        win.open();
        assert.deepEqual(win.openCalls[1], []);
    });
});
