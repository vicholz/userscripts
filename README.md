# userscripts

Tampermonkey and Greasemonkey userscripts.

## Scripts

- [ClearTrackers.user.js](./ClearTrackers.user.js) — strip tracking parameters and unwrap URL-encoded redirects.
- [AmazonSmileRedirector.user.js](./AmazonSmileRedirector.user.js) — send Amazon cart and checkout through smile.amazon.com.
- [FacebookLiveProducerTweaks.user.js](./FacebookLiveProducerTweaks.user.js) — small Facebook Live Producer fixes.
- [Hangouts Web Desktop Notifications.user.js](./Hangouts%20Web%20Desktop%20Notifications.user.js) — desktop notifications for hangouts.google.com.
- [MeetControlsToggle.user.js](./MeetControlsToggle.user.js) — hide or show Google Meet controls.
- [TamperTube.user.js](./TamperTube.user.js) — download menu for YouTube streams.

## Clear Trackers

Install the script in Tampermonkey or Violentmonkey from the raw file:

https://github.com/vicholz/userscripts/raw/master/ClearTrackers.user.js

It runs at `document-start` on all http(s) pages and does not need a network fetch.

On load, tracking parameters are removed with `history.replaceState`, so the page does not reload. If the opened URL is a redirector whose query contains an encoded `http:` or `https:` destination, the script navigates there with `location.replace`. Links (`a` and `area`), including nodes added later, are rewritten, and `click`, `auxclick`, `mousedown`, and `contextmenu` clean an `href` again so a site that rewrites it on click still navigates to the stripped URL. `history.pushState`, `history.replaceState`, and `window.open` are covered as well.

Redirectors include Google `/url` and AMP, Facebook `l.php`, Instagram `l.instagram.com`, YouTube `/redirect`, Reddit `out.reddit.com`, Outlook SafeLinks, Slack, Discord safety checks, LinkedIn, eBay rover links, Steam's link filter, Tumblr, and `href.li`. Generic encoded parameters such as `url`, `u`, `redirect`, `redirect_url`, `target`, `dest`, `goto`, `next`, `link`, and `out` are unwrapped when the value is an http(s) URL. Single- and double-encoded values are decoded, nested redirects are followed a limited number of times, and `javascript:` / `data:` targets are ignored. Tracker parameters are stripped from the destination too.

Global rules include `utm_*`, `fbclid`, `gclid`, `gbraid`, `wbraid`, `msclkid`, `mc_cid`, `mc_eid`, `yclid`, `_hsenc`, `_hsmi`, `igshid`, `si`, and `spm`. Provider rules cover Amazon (including a `/ref=` path rule), YouTube, Google, Facebook, X/Twitter, Reddit, eBay, AliExpress, TikTok, LinkedIn, and IMDb. Login, OAuth/SSO, payment, captcha, and web-archive URLs are not modified.

The rule shape follows [ClearURLs](https://github.com/ClearURLs/Addon). The lists live in the userscript, so they can drift from that project.

### Tests

```bash
npm test
```

The tests use the Node.js built-in test runner (Node 18 or newer) and cover tracker stripping, redirect unwrapping, sensitive-URL exceptions, and DOM/history rewriting.
