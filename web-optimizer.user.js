// ==UserScript==
// @name         Web Optimizer
// @namespace    https://github.com/bitcompromised/web-optimizer
// @version      1.0.0
// @description  Site-agnostic page optimizer: blocks the ad/bidder/cookie-sync stack on any site, stubs the SDKs that expect it, reaps third-party iframes, collapses dead ad space, quiets background tabs — plus a diagnostics panel that shows every fingerprint surface the host reads and every telemetry payload it sends, and lets you rewrite both. Alt+O settings, Alt+D diagnostics.
// @author       eadan
// @match        *://*/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @noframes
// ==/UserScript==

/*
 * Three layers, in the order they matter:
 *
 *   1. Requests that never fire.  Every third-party ad frame is its own JS realm
 *      with its own heap, timers and rAF loops; a blocked request costs nothing.
 *      Interception covers element src, DOM insertion, fetch, XHR, sendBeacon,
 *      WebSocket, EventSource, Worker and ServiceWorker.
 *   2. The site not throwing afterwards.  Pages call nitroAds/googletag/pbjs/fbq
 *      synchronously, so each blocked SDK needs a callable, chainable stub.
 *   3. What still gets through.  Whatever the host is allowed to send, the
 *      diagnostics panel records — the fingerprint surfaces it read and the
 *      payloads it built from them — and rewrite rules edit that data in flight.
 *
 * Nothing is site-specific. Named hosts cover the networks worth naming; the
 * heuristic layer catches the rest by shape (third-party host or path that reads
 * as ad/bid/sync/pixel traffic), which is what makes this work on a site nobody
 * has tuned it for. Every site keeps its own overrides under its hostname, and
 * anything the heuristics get wrong is one click to allow in the Traffic tab.
 */

(function () {
  'use strict';

  /** Userscript managers sandbox the script, so patching must target the real window. */
  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
  const NS = 'wopt';
  const HOST = String(location.hostname || '').toLowerCase();

  const noop = function () {};
  const safe = (fn, fallback) => { try { return fn(); } catch (e) { return fallback; } };

  /* ================================================================== *
   * Settings
   * ================================================================== */

  const DEFAULTS = {
    // --- network ---
    blockAds:        true,  // ad servers, prebid bidders, cookie syncs
    blockAnalytics:  true,  // GA/GTM, Segment, Amplitude, Mixpanel, Comscore
    blockReplay:     true,  // session recorders: Hotjar, FullStory, Clarity, Mouseflow
    blockSocial:     true,  // Facebook/TikTok/X/Reddit pixels and share widgets
    blockVideoAds:   true,  // Primis/sekindo/IMA and their video decoders
    heuristics:      true,  // catch unnamed networks by URL shape
    blockWorkers:    true,  // third-party Workers + tracker service workers
    blockSockets:    true,  // WebSocket/EventSource to blocked hosts
    // --- DOM ---
    reapFrames:      true,  // remove third-party iframes that slip through
    hideSlots:       true,  // hide + collapse leftover ad containers
    genericCosmetic: true,  // match ad containers by class/id shape, not by name
    killOverlays:    false, // newsletter/paywall modals + the scroll lock they set
    killCookieBanner:true,  // consent walls (the CMP itself is already blocked)
    killSticky:      false, // un-stick floating headers/footers/chat bubbles
    // --- rendering ---
    contentVis:      true,  // skip rendering off-screen cards
    lazyMedia:       true,  // loading=lazy / decoding=async / preload=none
    noAutoplay:      true,  // stop autoplaying video from starting a decoder
    noBlur:          true,  // drop backdrop-filter (GPU-expensive, cosmetic)
    noWillChange:    true,  // drop speculative compositor layers
    reduceMotion:    false, // near-instant animations/transitions
    unstickNav:      false, // let the top nav scroll away
    // --- runtime ---
    pauseHidden:     true,  // stop media/animation work while the tab is hidden
    throttleTimers:  true,  // clamp fast intervals installed by blocked origins
    passiveEvents:   true,  // force passive scroll/touch/wheel listeners
    preconnect:      true,  // early connection to the site's own API/CDN origins
    unloadGuard:     true,  // drop beforeunload/unload beacon handlers
    // --- privacy ---
    stripParams:     true,  // remove utm_*/gclid/fbclid from URLs and links
    unwrapLinks:     true,  // rewrite redirector links to their destination
    spoofSignals:    true,  // apply the Signals tab's policies
    logTelemetry:    true,  // record payloads for the Traffic tab
    filterCookies:   false, // refuse writes of known tracking cookies
    hideBlocking:    true,  // never admit to an ad blocker when asked
    // --- ui ---
    showHud:         false, // live heap / frame / node counter
  };

  /** Panel grouping and ordering. */
  const GROUPS = [
    ['Network', ['blockAds', 'blockAnalytics', 'blockReplay', 'blockSocial', 'blockVideoAds', 'heuristics', 'blockWorkers', 'blockSockets']],
    ['Document', ['reapFrames', 'hideSlots', 'genericCosmetic', 'killOverlays', 'killCookieBanner', 'killSticky']],
    ['Rendering', ['contentVis', 'lazyMedia', 'noAutoplay', 'noBlur', 'noWillChange', 'reduceMotion', 'unstickNav']],
    ['Runtime', ['pauseHidden', 'throttleTimers', 'passiveEvents', 'preconnect', 'unloadGuard']],
    ['Privacy', ['stripParams', 'unwrapLinks', 'spoofSignals', 'logTelemetry', 'filterCookies', 'hideBlocking']],
    ['Interface', ['showHud']],
  ];

  const LABELS = {
    blockAds:        ['Block ads & bidders', 'Ad servers, Prebid, GPT, Amazon TAM, cookie syncs'],
    blockAnalytics:  ['Block analytics', 'GA/GTM, Segment, Amplitude, Mixpanel, Comscore'],
    blockReplay:     ['Block session replay', 'Hotjar, FullStory, Clarity, Mouseflow, LogRocket'],
    blockSocial:     ['Block social pixels', 'Meta, TikTok, X, Reddit, Pinterest, LinkedIn'],
    blockVideoAds:   ['Kill video ad players', 'Primis/sekindo/IMA — each keeps a decoder alive'],
    heuristics:      ['Catch unnamed networks', 'Blocks third-party URLs shaped like ad/sync traffic'],
    blockWorkers:    ['Block third-party workers', 'Worker/SharedWorker and tracker service workers'],
    blockSockets:    ['Block tracker sockets', 'WebSocket + EventSource to blocked hosts'],
    reapFrames:      ['Reap third-party iframes', 'Biggest memory win — each frame is its own JS heap'],
    hideSlots:       ['Hide & collapse ad slots', 'Removes the reserved empty space'],
    genericCosmetic: ['Generic slot matching', 'Ad containers by class/id shape on any site'],
    killOverlays:    ['Remove blocking overlays', 'Newsletter/paywall modals and their scroll lock'],
    killCookieBanner:['Remove consent walls', 'The banner only; nothing is auto-accepted'],
    killSticky:      ['Un-stick floating chrome', 'Sticky headers, footers, chat bubbles'],
    contentVis:      ['Skip off-screen rendering', 'content-visibility on repeated cards'],
    lazyMedia:       ['Lazy-load media', 'Off-screen images/iframes load on demand'],
    noAutoplay:      ['Block autoplay', 'Muted background video still costs a decoder'],
    noBlur:          ['Disable blur effects', 'backdrop-filter is GPU-expensive'],
    noWillChange:    ['Drop will-change layers', 'Speculative layers cost VRAM'],
    reduceMotion:    ['Reduce motion', 'Near-instant animations'],
    unstickNav:      ['Unstick top nav', 'Nav scrolls away with the page'],
    pauseHidden:     ['Quiet background tab', 'Pause media + animations when hidden'],
    throttleTimers:  ['Throttle tracker timers', 'Clamp sub-second intervals from blocked code'],
    passiveEvents:   ['Force passive listeners', 'Scroll/touch/wheel handlers stop blocking paint'],
    preconnect:      ['Preconnect to site origins', 'Shaves the first-request handshake'],
    unloadGuard:     ['Drop unload handlers', 'Kills exit beacons, keeps the page bfcache-eligible'],
    stripParams:     ['Strip tracking params', 'utm_*, gclid, fbclid, and friends'],
    unwrapLinks:     ['Unwrap redirector links', 'Point links at their real destination'],
    spoofSignals:    ['Apply signal policies', 'Whatever the Signals tab is set to report'],
    logTelemetry:    ['Record telemetry', 'Payload capture for the Traffic tab'],
    filterCookies:   ['Filter tracking cookies', 'Refuse writes of _ga, _fbp, _gcl_au, …'],
    hideBlocking:    ['Hide the blocking', 'Bait elements measure as visible; SDKs report healthy'],
    showHud:         ['Show perf HUD', 'Live heap / frame / node counter'],
  };

  /* ---- storage -------------------------------------------------------- */

  const store = {
    get(key, fallback) {
      const raw = safe(() => (typeof GM_getValue === 'function'
        ? GM_getValue(NS + ':' + key, null)
        : localStorage.getItem(NS + ':' + key)), null);
      if (raw === null || raw === undefined) return fallback;
      if (typeof raw === 'object') return raw;
      const parsed = safe(() => JSON.parse(raw), undefined);
      return parsed === undefined ? fallback : parsed;
    },
    set(key, value) {
      safe(() => {
        if (typeof GM_setValue === 'function') GM_setValue(NS + ':' + key, JSON.stringify(value));
        else localStorage.setItem(NS + ':' + key, JSON.stringify(value));
      });
    },
  };

  // Global defaults, then this hostname's overrides. Sites differ enough that one
  // global config either under-blocks everywhere or breaks a single site badly.
  const globalCfg = Object.assign({}, DEFAULTS, store.get('cfg', {}));
  const siteCfg = store.get('site:' + HOST, {});
  const cfg = Object.assign({}, globalCfg, siteCfg);

  /** Hostnames the whole script sits out on, written by the panel's power button. */
  let disabledSites = store.get('disabled', []);
  const OFF = disabledSites.indexOf(HOST) !== -1;

  function setToggle(key, value, siteOnly) {
    cfg[key] = value;
    if (siteOnly) {
      siteCfg[key] = value;
      store.set('site:' + HOST, siteCfg);
    } else {
      globalCfg[key] = value;
      store.set('cfg', globalCfg);
      delete siteCfg[key];
      store.set('site:' + HOST, siteCfg);
    }
  }

  function setSiteEnabled(on) {
    disabledSites = disabledSites.filter((h) => h !== HOST);
    if (!on) disabledSites.push(HOST);
    store.set('disabled', disabledSites);
  }

  /** User list additions, one host per line, edited in the panel. */
  let userBlock = store.get('userBlock', []);
  let userAllow = store.get('userAllow', []);

  /* ================================================================== *
   * Host lists
   *
   * Matched against the URL's hostname, never the whole URL — ad requests
   * routinely carry the first-party domain inside their query string
   * (?url=https%3A%2F%2Fexample.com%2F), and a substring test would wave
   * those straight through while blocking the site's own API.
   * ================================================================== */

  /** Infrastructure that is never the tracker: CDNs, fonts, payments, captchas. */
  const ALLOW_HOSTS = [
    'stripe.com', 'stripe.network', 'paypal.com', 'paypalobjects.com',
    'fonts.gstatic.com', 'fonts.googleapis.com', 'gstatic.com',
    'recaptcha.net', 'hcaptcha.com', 'cloudflare.com', 'cloudflareinsights.com',
    'jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'bootstrapcdn.com',
    'ajax.googleapis.com', 'firebaseio.com', 'firebase.googleapis.com',
    'youtube.com', 'youtube-nocookie.com', 'ytimg.com', 'vimeo.com', 'vimeocdn.com',
    'twitch.tv', 'jwpcdn.com', 'jwplayer.com', 'brightcove.net', 'wistia.com',
    'akamaized.net', 'akamaihd.net', 'fastly.net', 'cloudfront.net',
    'imgix.net', 'cloudinary.com', 'gravatar.com', 'wp.com',
  ];

  const AD_HOSTS = [
    // ad managers / SSPs
    'nitropay.com', 'nit.ro', 'nitrocnct.com', 'ezoic.net', 'ezoic.com',
    'mediavine.com', 'adthrive.com', 'raptive.com', 'monumetric.com',
    'playwire.com', 'freestar.com', 'snigelweb.com', 'venatusmedia.com',
    'doubleclick.net', 'googlesyndication.com', 'googletagservices.com',
    'adtrafficquality.google', 'ad-delivery.net', 'googleadservices.com',
    'amazon-adsystem.com', 'btloader.com', 'confiant-integrations.net',
    'adnxs.com', 'adnxs-simple.com', 'pubmatic.com', 'openx.net', 'openx.com',
    'rubiconproject.com', 'magnite.com', '3lift.com', 'triplelift.com',
    'criteo.com', 'criteo.net', 'indexww.com', 'casalemedia.com',
    'smartadserver.com', 'sascdn.com', 'bidswitch.net', 'sharethrough.com',
    'media.net', 'teads.tv', 'taboola.com', 'outbrain.com', 'zergnet.com',
    'revcontent.com', 'mgid.com', 'adskeeper.com', 'contentexchange.me',
    'sonobi.com', 'inmobi.com', 'yellowblue.io', 'sovrn.com', 'lijit.com',
    'gumgum.com', 'onetag-sys.com', 'adform.net', 'adroll.com',
    'adsrvr.org', 'contextweb.com', 'deepintent.com', 'admanmedia.com',
    'servenobid.com', 'nativo.com', 'ntv.io', 'postrelease.com', '33across.com',
    'omnitagjs.com', 'ay.delivery', 'ad.gt', '1rx.io', 'fastclick.net',
    'smaato.net', 'applovin.com', 'unityads.unity3d.com', 'vungle.com',
    'pubnative.net', 'adcolony.com', 'chartboost.com', 'ironsrc.com',
    'zemanta.com', 'adlooxtracking.com', 'yieldmo.com', 'districtm.io',
    'rtbhouse.com', 'adsafeprotected.com', 'moatads.com', 'doubleverify.com',
    'flashtalking.com', 'serving-sys.com', 'sizmek.com', 'undertone.com',
    'kargo.com', 'connatix.com', 'anyclip.com', 'vidazoo.com', 'aniview.com',
    'exoclick.com', 'juicyads.com', 'popads.net', 'propellerads.com',
    'adsterra.com', 'hilltopads.net', 'trafficjunky.net', 'bidvertiser.com',
    // identity graphs / cookie syncs
    'id5-sync.com', 'privacymanager.io', 'p7cloud.net', 'cpx.to',
    'arcspan.com', 'captify.co.uk', 'liveramp.com', 'rlcdn.com',
    'crwdcntrl.net', 'demdex.net', 'everesttech.net', 'agkn.com', 'bluekai.com',
    'quantserve.com', 'quantcount.com', 'tapad.com', 'adsymptotic.com',
    'hadronid.net', 'dns-finder.com', 'crsspxl.com', 'pippio.com',
    'mathtag.com', 'simpli.fi', 'turn.com', 'eyeota.net', 'exelator.com',
    'semasio.net', 'zeotap.com', 'intentiq.com', 'uidapi.com', 'prebid.org',
    // consent management (the wall itself; nothing is auto-accepted)
    'onetrust.com', 'cookielaw.org', 'cookiepro.com', 'trustarc.com',
    'quantcast.mgr.consensu.org', 'sourcepoint.mgr.consensu.org', 'sp-prod.net',
    'usercentrics.eu', 'cookiebot.com', 'cookieyes.com', 'iubenda.com',
    'consensu.org', 'didomi.io', 'privacy-center.org', 'osano.com',
  ];

  const ANALYTICS_HOSTS = [
    'googletagmanager.com', 'google-analytics.com', 'analytics.google.com',
    'scorecardresearch.com', 'sentry.io', 'sentry-cdn.com', 'ingest.sentry.io',
    'datadoghq.com', 'datadoghq-browser-agent.com', 'bugsnag.com',
    'segment.io', 'segment.com', 'amplitude.com', 'mixpanel.com',
    'newrelic.com', 'nr-data.net', 'chartbeat.com', 'chartbeat.net',
    'parsely.com', 'parse.ly', 'permutive.com', 'kissmetrics.com',
    'heap.io', 'heapanalytics.com', 'statcounter.com', 'quantummetric.com',
    'branch.io', 'appsflyer.com', 'adjust.com', 'kochava.com', 'singular.net',
    'optimizely.com', 'ab.tasty.com', 'abtasty.com', 'vwo.com', 'visualwebsiteoptimizer.com',
    'launchdarkly.com', 'split.io', 'algolia.net.insights', 'snowplowanalytics.com',
    'matomo.cloud', 'piwik.pro', 'plausible.io', 'posthog.com', 'i.posthog.com',
    'cxense.com', 'lytics.io', 'tealiumiq.com', 'tiqcdn.com', 'ensighten.com',
    'krxd.net', 'salesforceliveagent.com', 'marketo.net', 'mktoresp.com',
    'pardot.com', 'hubspot.com', 'hs-analytics.net', 'hsforms.net', 'hs-scripts.com',
    'intercom.io', 'intercomcdn.com', 'drift.com', 'driftt.com', 'zdassets.com',
    'klaviyo.com', 'listrak.com', 'bronto.com', 'omtrdc.net', 'adobedtm.com',
    '2o7.net', 'sc.omtrdc.net', 'demdex.com', 'yandex.ru', 'mc.yandex.ru',
    'clarity.ms', 'bat.bing.com', 'clicktale.net', 'decibelinsight.net',
  ];

  const REPLAY_HOSTS = [
    'hotjar.com', 'hotjar.io', 'fullstory.com', 'fs.hotjar.com', 'clarity.ms',
    'mouseflow.com', 'logrocket.com', 'logrocket.io', 'lr-ingest.io',
    'smartlook.com', 'inspectlet.com', 'luckyorange.com', 'luckyorange.net',
    'crazyegg.com', 'sessioncam.com', 'contentsquare.net', 'quantummetric.com',
    'glassboxdigital.io', 'userzoom.com', 'trackjs.com',
  ];

  const SOCIAL_HOSTS = [
    'connect.facebook.net', 'facebook.com/tr', 'facebook.net', 'fbcdn.net',
    'analytics.tiktok.com', 'tiktok.com', 'ttwstatic.com',
    'ads-twitter.com', 'analytics.twitter.com', 't.co', 'static.ads-twitter.com',
    'redditstatic.com', 'reddit.com/api/v2/pixel', 'ads.pinterest.com',
    'ct.pinterest.com', 'snapchat.com', 'sc-static.net',
    'licdn.com', 'ads.linkedin.com', 'snap.licdn.com', 'px.ads.linkedin.com',
    'addthis.com', 'addtoany.com', 'sharethis.com', 'disqus.com', 'disquscdn.com',
  ];

  const VIDEO_AD_HOSTS = [
    'primis.tech', 'sekindo.com', 'imasdk.googleapis.com', 'innovid.com',
    'spotxchange.com', 'spotx.tv', 'springserve.com', 'tremorhub.com',
    'adsmoloco.com', 'videoamp.com', 'beachfront.com', 'telaria.com',
    'unrulymedia.com', 'vidoomy.com', 'vi.ai', 'ex.co', 'stickyadstv.com',
  ];

  /** Host families that vary by subdomain or ccTLD and are not worth enumerating. */
  const AD_HOST_RE = /^(pagead\d*|securepubads|adservice|partnerad|tpc|pixel|sync|match|cs|cm|ib|ssp|rtb)\.(google|googlesyndication|doubleclick|adnxs|criteo)\./i;

  /* ---- heuristics ------------------------------------------------------
   * What makes this work on a site nobody has tuned it for. Third-party only:
   * a first-party /api/track is the site's own business, and a first-party
   * /ads.js is often the very bait script that ad-block detectors watch.        */

  /** A hostname label that only ever appears on ad/telemetry infrastructure. */
  const HEUR_HOST_RE = new RegExp(
    '(^|[.-])(' +
    'ads?|adserver|adservers|adserving|adsystem|adservice|adtech|adtechnology|' +
    'advert|adverts|advertising|advertisement|banners?|popunder|' +
    'doubleclick|prebid|bidder|bidding|hbopenbid|openrtb|rtb|dsp|ssp|' +
    'pixels?|beacons?|telemetry|metrics|analytics|stats|logging|collector|' +
    'track|tracker|tracking|trk|clickserve|clicktrack|impression|' +
    'usersync|cookiesync|idsync|dmp' +
    ')([.-]|$)', 'i');

  /** A path that reads as a call to an ad/telemetry endpoint. */
  const HEUR_PATH_RE = new RegExp(
    '(^|/)(' +
    'ads?|adx|adcall|adframe|adserver|adserve|adview|adclick|adimp|advert(isement)?s?|' +
    'banner|banners|popunder|interstitial|' +
    'prebid|hb|headerbid(ding)?|openrtb|rtb|bid|bids|bidder|auction|' +
    'usersync|cookiesync|idsync|sync|match|pixel|pixels|beacon|' +
    'collect|track|tracking|telemetry|metrics|analytics|event|events|' +
    'impression|imp|conversion|activity|log|logs|batch' +
    ')([0-9._/-]|$)', 'i');

  /** Query shapes that only exist to carry an auction or an identity. */
  const HEUR_QUERY_RE = /(^|&)(gdpr_consent|us_privacy|gpp_sid|tcf|prebid|bidid|auctionid|adunit|iu=|cust_params|correlator|dnt=|_ga=|cid=|tid=|fbp=|advertiser_id|idfa|gaid)/i;

  /** Filenames the ad stack ships under, wherever it is hosted. */
  const HEUR_FILE_RE = /\/(prebid[.\w-]*|gpt[.\w-]*|apstag|pubads[._-]?impl|adsbygoogle|ads[.\w-]*|analytics[.\w-]*|gtm|gtag|fbevents|hotjar|clarity|fullstory|recorder|smartlook)\.js(\?|$)/i;

  /* ---- matching -------------------------------------------------------- */

  /** Multi-label public suffixes common enough to matter for first-party checks. */
  const MULTI_TLD = /\.(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/i;

  function registrable(host) {
    const parts = String(host).split('.');
    if (parts.length <= 2) return host;
    return parts.slice(MULTI_TLD.test(host) ? -3 : -2).join('.');
  }

  const SELF = registrable(HOST);

  /** Suffix match, so "sync.adnxs.com" hits "adnxs.com" but "notadnxs.com" does not. */
  function hostIn(host, list) {
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      if (d.indexOf('/') !== -1) continue; // host/path entries handled by the caller
      if (host === d || host.endsWith('.' + d)) return true;
    }
    return false;
  }

  function pairIn(host, path, list) {
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      const slash = d.indexOf('/');
      if (slash === -1) continue;
      const h = d.slice(0, slash);
      const p = d.slice(slash);
      if ((host === h || host.endsWith('.' + h)) && path.indexOf(p) === 0) return true;
    }
    return false;
  }

  /* ================================================================== *
   * Request ledger — every decision the script makes, for the Traffic tab
   * ================================================================== */

  const LEDGER_MAX = 600;
  const ledger = [];            // newest last
  const byHost = new Map();     // host -> { blocked, allowed }
  let blockedTotal = 0;
  let allowedTracked = 0;
  let framesReaped = 0;
  let seq = 0;

  function tally(host, blockedFlag) {
    let e = byHost.get(host);
    if (!e) { e = { blocked: 0, allowed: 0 }; byHost.set(host, e); }
    if (blockedFlag) { e.blocked++; blockedTotal++; } else { e.allowed++; allowedTracked++; }
  }

  /** Split a URL's query and a string body into flat key/value pairs for display. */
  function readPayload(url, body) {
    const out = [];
    safe(() => {
      const u = new URL(url, location.href);
      u.searchParams.forEach((v, k) => out.push({ k, v, from: 'query' }));
    });
    if (typeof body === 'string' && body) {
      const trimmed = body.trim();
      if (trimmed[0] === '{' || trimmed[0] === '[') {
        const json = safe(() => JSON.parse(trimmed), null);
        if (json) flatten(json, '', out);
        else out.push({ k: 'body', v: trimmed.slice(0, 400), from: 'body' });
      } else if (trimmed.indexOf('=') !== -1) {
        safe(() => new URLSearchParams(trimmed).forEach((v, k) => out.push({ k, v, from: 'body' })),
          out.push({ k: 'body', v: trimmed.slice(0, 400), from: 'body' }));
      } else {
        out.push({ k: 'body', v: trimmed.slice(0, 400), from: 'body' });
      }
    } else if (body) {
      out.push({ k: 'body', v: '[' + (body.constructor && body.constructor.name || 'binary') + ']', from: 'body' });
    }
    return out;
  }

  function flatten(value, prefix, out, depth) {
    depth = depth || 0;
    if (depth > 4 || out.length > 120) return;
    if (value === null || typeof value !== 'object') {
      out.push({ k: prefix || 'value', v: String(value), from: 'body' });
      return;
    }
    for (const key of Object.keys(value)) {
      flatten(value[key], prefix ? prefix + '.' + key : key, out, depth + 1);
    }
  }

  /**
   * Record one request. `why` is the rule that decided it, which is what makes
   * a heuristic false positive diagnosable instead of just mysterious breakage.
   */
  function record(kind, url, opts) {
    opts = opts || {};
    let host = '', path = '';
    safe(() => { const u = new URL(url, location.href); host = u.hostname.toLowerCase(); path = u.pathname; });
    tally(host || '(relative)', !!opts.blocked);
    if (!cfg.logTelemetry && !opts.blocked) return;

    const entry = {
      id: ++seq,
      t: Date.now(),
      kind,
      url: String(url).slice(0, 2000),
      host: host || '(relative)',
      path,
      blocked: !!opts.blocked,
      why: opts.why || '',
      edited: !!opts.edited,
      params: opts.blocked && !cfg.logTelemetry ? [] : readPayload(url, opts.body),
    };
    ledger.push(entry);
    if (ledger.length > LEDGER_MAX) ledger.splice(0, ledger.length - LEDGER_MAX);
    return entry;
  }

  /* ================================================================== *
   * Blocking decision
   * ================================================================== */

  const decisionCache = new Map();

  function classify(url) {
    if (!url || typeof url !== 'string') return null;
    if (/^(data|blob|about|javascript|mailto|tel|#):?/i.test(url)) return null;

    let u;
    try { u = new URL(url, location.href); } catch (e) { return null; }
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    const query = u.search.toLowerCase();
    if (!host) return null;

    if (hostIn(host, userAllow)) return { blocked: false, why: 'user allow' };
    if (hostIn(host, userBlock)) return { blocked: true, why: 'user block' };
    if (url.toLowerCase().indexOf('recaptcha') !== -1) return { blocked: false, why: 'captcha' };
    if (hostIn(host, ALLOW_HOSTS)) return { blocked: false, why: 'infrastructure' };

    const thirdParty = registrable(host) !== SELF;

    if (cfg.blockAds && (hostIn(host, AD_HOSTS) || AD_HOST_RE.test(host))) return { blocked: true, why: 'ad network' };
    if (cfg.blockVideoAds && hostIn(host, VIDEO_AD_HOSTS)) return { blocked: true, why: 'video ad' };
    if (cfg.blockAnalytics && hostIn(host, ANALYTICS_HOSTS)) return { blocked: true, why: 'analytics' };
    if (cfg.blockReplay && hostIn(host, REPLAY_HOSTS)) return { blocked: true, why: 'session replay' };
    if (cfg.blockSocial && (hostIn(host, SOCIAL_HOSTS) || pairIn(host, path, SOCIAL_HOSTS))) return { blocked: true, why: 'social pixel' };

    if (cfg.heuristics && thirdParty) {
      if (HEUR_HOST_RE.test(host)) return { blocked: true, why: 'heuristic: host' };
      if (HEUR_FILE_RE.test(path)) return { blocked: true, why: 'heuristic: filename' };
      if (HEUR_PATH_RE.test(path) && (path.length < 48 || HEUR_QUERY_RE.test(query))) {
        return { blocked: true, why: 'heuristic: path' };
      }
      // A cross-origin 1x1-shaped GIF/PNG request with an id in the query is a pixel.
      if (/\.(gif|png)$/.test(path) && HEUR_QUERY_RE.test(query)) return { blocked: true, why: 'heuristic: pixel' };
    }

    // Not blocked, but worth logging. First-party telemetry is the case rewrite
    // rules exist for — it cannot be dropped without breaking the site, so it has
    // to be visible in the Traffic tab to be editable at all.
    if (!thirdParty && (HEUR_PATH_RE.test(path) || HEUR_QUERY_RE.test(query))) {
      return { blocked: false, why: 'first-party telemetry' };
    }
    return { blocked: false, why: thirdParty ? 'third party' : 'first party' };
  }

  function decide(url) {
    if (typeof url !== 'string') return null;
    let d = decisionCache.get(url);
    if (d === undefined) {
      d = classify(url);
      if (decisionCache.size > 4000) decisionCache.clear();
      decisionCache.set(url, d);
    }
    return d;
  }

  /** The hot path: block-or-not plus a ledger entry. */
  function isBlocked(url, kind, body) {
    if (OFF) return false;
    const d = decide(typeof url === 'string' ? url : String(url || ''));
    if (!d) return false;
    if (d.blocked) { record(kind || 'request', url, { blocked: true, why: d.why, body }); return true; }
    if (cfg.logTelemetry && (d.why === 'third party' || d.why === 'first-party telemetry')) {
      record(kind || 'request', url, { blocked: false, why: d.why, body });
    }
    return false;
  }

  /* ================================================================== *
   * Rewrite rules — editing what the host reports about you
   *
   * A rule is { on, field, action, value, enabled }. `on` matches the request
   * host (substring, or /regex/), `field` matches a query or body key (exact,
   * case-insensitive, trailing * wildcard). Rules run on requests that were
   * NOT blocked: blocking removes the request, rules edit the one you keep —
   * which is what you want for first-party telemetry you cannot drop without
   * breaking the site.
   * ================================================================== */

  let rules = store.get('rules', []);

  const RULE_ACTIONS = ['set', 'remove', 'random', 'block'];

  function saveRules() { store.set('rules', rules); }

  function ruleMatchesHost(rule, host) {
    const on = String(rule.on || '').trim();
    if (!on || on === '*') return true;
    if (on[0] === '/' && on.lastIndexOf('/') > 0) {
      const body = on.slice(1, on.lastIndexOf('/'));
      const flags = on.slice(on.lastIndexOf('/') + 1);
      return safe(() => new RegExp(body, flags).test(host), false);
    }
    return host.indexOf(on.toLowerCase()) !== -1;
  }

  function ruleMatchesField(rule, key) {
    const f = String(rule.field || '').trim().toLowerCase();
    if (!f || f === '*') return true;
    const k = String(key).toLowerCase();
    if (f.charAt(f.length - 1) === '*') return k.indexOf(f.slice(0, -1)) === 0;
    return k === f;
  }

  let ruleHits = 0;

  function randomValue(seedKey) {
    // Shaped like the identifiers these fields normally carry, so a rewritten
    // value is not obviously a rewritten value.
    const hex = () => Math.floor(Math.random() * 16).toString(16);
    let out = '';
    for (let i = 0; i < 32; i++) out += hex();
    return seedKey && /id$/i.test(seedKey)
      ? out.slice(0, 8) + '-' + out.slice(8, 12) + '-' + out.slice(12, 16) + '-' + out.slice(16, 20) + '-' + out.slice(20, 32)
      : out.slice(0, 16);
  }

  /** @returns {{url:string, body:*, edited:boolean, drop:boolean}} */
  function applyRules(url, body) {
    const result = { url, body, edited: false, drop: false };
    if (OFF || !rules.length) return result;

    let host = '';
    safe(() => { host = new URL(url, location.href).hostname.toLowerCase(); });
    const active = rules.filter((r) => r.enabled !== false && ruleMatchesHost(r, host));
    if (!active.length) return result;

    for (const r of active) {
      if (r.action === 'block' && (!r.field || r.field === '*')) { result.drop = true; return result; }
    }

    // --- query string ---
    safe(() => {
      const u = new URL(url, location.href);
      let touched = false;
      const keys = [];
      u.searchParams.forEach((v, k) => keys.push(k));
      for (const k of keys) {
        for (const r of active) {
          if (!ruleMatchesField(r, k)) continue;
          if (r.action === 'remove' || r.action === 'block') { u.searchParams.delete(k); touched = true; }
          else if (r.action === 'random') { u.searchParams.set(k, randomValue(k)); touched = true; }
          else { u.searchParams.set(k, String(r.value == null ? '' : r.value)); touched = true; }
        }
      }
      if (touched) { result.url = u.href; result.edited = true; ruleHits++; }
    });

    // --- body ---
    if (typeof body === 'string' && body) {
      const trimmed = body.trim();
      if (trimmed[0] === '{') {
        const json = safe(() => JSON.parse(trimmed), null);
        if (json && typeof json === 'object') {
          if (editObject(json, active, '')) {
            result.body = JSON.stringify(json);
            result.edited = true;
            ruleHits++;
          }
        }
      } else if (trimmed.indexOf('=') !== -1 && trimmed.indexOf('\n') === -1) {
        safe(() => {
          const p = new URLSearchParams(trimmed);
          let touched = false;
          const keys = [];
          p.forEach((v, k) => keys.push(k));
          for (const k of keys) {
            for (const r of active) {
              if (!ruleMatchesField(r, k)) continue;
              if (r.action === 'remove' || r.action === 'block') { p.delete(k); touched = true; }
              else if (r.action === 'random') { p.set(k, randomValue(k)); touched = true; }
              else { p.set(k, String(r.value == null ? '' : r.value)); touched = true; }
            }
          }
          if (touched) { result.body = p.toString(); result.edited = true; ruleHits++; }
        });
      }
    }
    return result;
  }

  function editObject(obj, active, prefix, depth) {
    depth = depth || 0;
    if (depth > 5 || !obj || typeof obj !== 'object') return false;
    let touched = false;
    for (const key of Object.keys(obj)) {
      const full = prefix ? prefix + '.' + key : key;
      const value = obj[key];
      if (value && typeof value === 'object') {
        if (editObject(value, active, full, depth + 1)) touched = true;
        continue;
      }
      for (const r of active) {
        if (!ruleMatchesField(r, key) && !ruleMatchesField(r, full)) continue;
        if (r.action === 'remove' || r.action === 'block') { delete obj[key]; touched = true; }
        else if (r.action === 'random') { obj[key] = randomValue(key); touched = true; }
        else { obj[key] = r.value == null ? '' : r.value; touched = true; }
      }
    }
    return touched;
  }

  /**
   * Single gate every outbound vector runs through: block, rewrite, or pass.
   * @returns {{drop:boolean, url:string, body:*}}
   */
  /**
   * Origins this site actually used last time, so the next load can preconnect
   * to something real instead of guessing at "api." and "cdn." prefixes.
   */
  const KNOWN_ORIGINS = 'origins:' + HOST;
  let knownOrigins = store.get(KNOWN_ORIGINS, []);
  const seenOrigins = new Set(knownOrigins);

  function noteOrigin(url) {
    safe(() => {
      const u = new URL(url, location.href);
      if (u.protocol !== 'https:' || u.hostname === HOST) return;
      if (registrable(u.hostname.toLowerCase()) !== SELF) return;   // first-party only
      if (seenOrigins.has(u.origin)) return;
      seenOrigins.add(u.origin);
      knownOrigins = [...seenOrigins].slice(-4);
      store.set(KNOWN_ORIGINS, knownOrigins);
    });
  }

  function gate(kind, url, body) {
    const raw = typeof url === 'string' ? url : String(url || '');
    noteOrigin(raw);
    if (isBlocked(raw, kind, body)) return { drop: true, url: raw, body };
    const out = applyRules(raw, body);
    if (out.drop) { record(kind, raw, { blocked: true, why: 'rule: block', body }); return { drop: true, url: raw, body }; }
    if (out.edited) record(kind, out.url, { blocked: false, why: 'rule: edited', body: out.body, edited: true });
    return { drop: false, url: out.url, body: out.body };
  }

  /* ================================================================== *
   * Signals — the fingerprint surfaces, what read them, what they report
   *
   * Every hook is read-through by default: mode "real" changes nothing and only
   * counts accesses, so the Signals tab first tells you what a site actually
   * looked at before you decide to lie about any of it.
   * ================================================================== */

  const sigPolicy = store.get('signals', {});   // id -> { mode, value }
  const sigStat = new Map();                    // id -> { reads, real, reported }
  const sigRandom = new Map();                  // id -> value chosen for this page load

  const UA_PRESETS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
  ];

  const GPU_PRESETS = [
    'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'Apple GPU',
  ];

  const TZ_PRESETS = ['UTC', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Europe/Warsaw', 'Asia/Tokyo'];

  /**
   * kind: 'nav' | 'screen' | 'custom'. `type` drives how a spoofed string is
   * coerced back to the shape the page expects — a site that gets "8" where it
   * expected the number 8 will behave differently, and that is itself a signal.
   */
  const SIGNALS = [
    { id: 'userAgent', kind: 'nav', prop: 'userAgent', group: 'Browser', label: 'navigator.userAgent', type: 'string', presets: UA_PRESETS },
    { id: 'appVersion', kind: 'nav', prop: 'appVersion', group: 'Browser', label: 'navigator.appVersion', type: 'string' },
    { id: 'platform', kind: 'nav', prop: 'platform', group: 'Browser', label: 'navigator.platform', type: 'string', presets: ['Win32', 'MacIntel', 'Linux x86_64'] },
    { id: 'vendor', kind: 'nav', prop: 'vendor', group: 'Browser', label: 'navigator.vendor', type: 'string', presets: ['Google Inc.', 'Apple Computer, Inc.', ''] },
    { id: 'language', kind: 'nav', prop: 'language', group: 'Browser', label: 'navigator.language', type: 'string', presets: ['en-US', 'en-GB', 'de-DE', 'pl-PL'] },
    { id: 'languages', kind: 'nav', prop: 'languages', group: 'Browser', label: 'navigator.languages', type: 'list', presets: ['en-US,en', 'en-GB,en'] },
    { id: 'hardwareConcurrency', kind: 'nav', prop: 'hardwareConcurrency', group: 'Device', label: 'navigator.hardwareConcurrency', type: 'number', presets: ['2', '4', '8', '16'] },
    { id: 'deviceMemory', kind: 'nav', prop: 'deviceMemory', group: 'Device', label: 'navigator.deviceMemory', type: 'number', presets: ['2', '4', '8'] },
    { id: 'maxTouchPoints', kind: 'nav', prop: 'maxTouchPoints', group: 'Device', label: 'navigator.maxTouchPoints', type: 'number', presets: ['0', '1', '5'] },
    { id: 'webdriver', kind: 'nav', prop: 'webdriver', group: 'Browser', label: 'navigator.webdriver', type: 'boolean', presets: ['false', 'true'] },
    { id: 'doNotTrack', kind: 'nav', prop: 'doNotTrack', group: 'Browser', label: 'navigator.doNotTrack', type: 'string', presets: ['1', '0', 'null'] },
    { id: 'plugins', kind: 'custom', group: 'Browser', label: 'navigator.plugins.length', type: 'number', presets: ['0', '3', '5'] },
    { id: 'screenW', kind: 'screen', prop: 'width', group: 'Display', label: 'screen.width', type: 'number', presets: ['1280', '1920', '2560'] },
    { id: 'screenH', kind: 'screen', prop: 'height', group: 'Display', label: 'screen.height', type: 'number', presets: ['720', '1080', '1440'] },
    { id: 'availW', kind: 'screen', prop: 'availWidth', group: 'Display', label: 'screen.availWidth', type: 'number' },
    { id: 'availH', kind: 'screen', prop: 'availHeight', group: 'Display', label: 'screen.availHeight', type: 'number' },
    { id: 'colorDepth', kind: 'screen', prop: 'colorDepth', group: 'Display', label: 'screen.colorDepth', type: 'number', presets: ['24', '30'] },
    { id: 'pixelRatio', kind: 'custom', group: 'Display', label: 'devicePixelRatio', type: 'number', presets: ['1', '1.5', '2'] },
    { id: 'timezone', kind: 'custom', group: 'Locale', label: 'Intl timezone', type: 'string', presets: TZ_PRESETS },
    { id: 'tzOffset', kind: 'custom', group: 'Locale', label: 'Date.getTimezoneOffset', type: 'number', presets: ['0', '-60', '-120', '300', '480'] },
    { id: 'canvas', kind: 'custom', group: 'Fingerprint', label: 'Canvas readback', type: 'noise', presets: [] },
    { id: 'webglVendor', kind: 'custom', group: 'Fingerprint', label: 'WebGL vendor', type: 'string', presets: ['Google Inc. (Intel)', 'Google Inc. (NVIDIA)', 'Apple Inc.'] },
    { id: 'webglRenderer', kind: 'custom', group: 'Fingerprint', label: 'WebGL renderer', type: 'string', presets: GPU_PRESETS },
    { id: 'audio', kind: 'custom', group: 'Fingerprint', label: 'AudioContext readback', type: 'noise', presets: [] },
    { id: 'referrer', kind: 'custom', group: 'Context', label: 'document.referrer', type: 'string', presets: ['', 'https://www.google.com/'] },
    { id: 'battery', kind: 'custom', group: 'Device', label: 'navigator.getBattery', type: 'string', presets: [] },
    { id: 'connection', kind: 'custom', group: 'Device', label: 'navigator.connection.effectiveType', type: 'string', presets: ['4g', '3g', 'slow-2g'] },
  ];

  const SIGNAL_BY_ID = {};
  for (const s of SIGNALS) SIGNAL_BY_ID[s.id] = s;

  function policyOf(id) {
    const p = sigPolicy[id];
    return p && p.mode ? p : { mode: 'real', value: '' };
  }

  function setPolicy(id, mode, value) {
    sigPolicy[id] = { mode, value: value == null ? '' : String(value) };
    store.set('signals', sigPolicy);
    sigRandom.delete(id);
  }

  function statOf(id) {
    let s = sigStat.get(id);
    if (!s) { s = { reads: 0, real: undefined, reported: undefined }; sigStat.set(id, s); }
    return s;
  }

  function coerce(def, raw, real) {
    if (def.type === 'number') { const n = Number(raw); return isNaN(n) ? real : n; }
    if (def.type === 'boolean') return raw === true || raw === 'true' || raw === '1';
    if (def.type === 'list') return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
    if (raw === 'null') return null;
    return String(raw);
  }

  function randomFor(def, real) {
    if (sigRandom.has(def.id)) return sigRandom.get(def.id);
    let v;
    if (def.presets && def.presets.length) v = coerce(def, def.presets[Math.floor(Math.random() * def.presets.length)], real);
    else if (typeof real === 'number') v = Math.max(1, Math.round(real * (0.5 + Math.random())));
    else if (typeof real === 'boolean') v = Math.random() < 0.5;
    else v = String(real || '') + Math.floor(Math.random() * 1e6).toString(36);
    sigRandom.set(def.id, v);
    return v;
  }

  function blankFor(def, real) {
    if (def.type === 'number') return 0;
    if (def.type === 'boolean') return false;
    if (def.type === 'list') return [];
    return '';
  }

  /** Count the read, then answer with whatever the policy says to answer. */
  function probe(id, real) {
    const def = SIGNAL_BY_ID[id];
    const st = statOf(id);
    st.reads++;
    st.real = real;
    if (!def || !cfg.spoofSignals || OFF) { st.reported = real; return real; }
    const p = policyOf(id);
    let out = real;
    if (p.mode === 'spoof') out = coerce(def, p.value, real);
    else if (p.mode === 'random') out = randomFor(def, real);
    else if (p.mode === 'block') out = blankFor(def, real);
    st.reported = out;
    return out;
  }

  /* ---- installing the hooks ------------------------------------------- */

  function ownDescriptor(obj, prop) {
    let o = obj;
    while (o) {
      const d = Object.getOwnPropertyDescriptor(o, prop);
      if (d) return { d, owner: o };
      o = Object.getPrototypeOf(o);
    }
    return null;
  }

  /**
   * Hook a property on its prototype when possible: a page that reads
   * Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent') sees a
   * getter either way, which is what it would see unmodified.
   */
  function hookProp(protoObj, instance, prop, id) {
    const target = protoObj && ownDescriptor(protoObj, prop) ? protoObj : instance;
    const found = ownDescriptor(target, prop);
    if (!found || !found.d.configurable) return false;
    const d = found.d;
    const realGet = d.get ? d.get : function () { return d.value; };
    return safe(() => {
      Object.defineProperty(found.owner === target ? target : instance, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get() { return probe(id, safe(() => realGet.call(this), undefined)); },
        set: d.set || undefined,
      });
      return true;
    }, false);
  }

  function installSignals() {
    const nav = W.navigator;
    const scr = W.screen;

    for (const def of SIGNALS) {
      if (def.kind === 'nav') hookProp(W.Navigator && W.Navigator.prototype, nav, def.prop, def.id);
      else if (def.kind === 'screen') hookProp(W.Screen && W.Screen.prototype, scr, def.prop, def.id);
    }

    // devicePixelRatio lives on window itself.
    hookProp(null, W, 'devicePixelRatio', 'pixelRatio');

    // document.referrer
    hookProp(W.Document && W.Document.prototype, W.document, 'referrer', 'referrer');

    // navigator.plugins — length is the fingerprint; an empty PluginArray is a
    // perfectly ordinary thing for a browser to have.
    safe(() => {
      const d = ownDescriptor(W.Navigator && W.Navigator.prototype || nav, 'plugins');
      if (!d || !d.d.configurable) return;
      const realGet = d.d.get;
      Object.defineProperty(W.Navigator.prototype, 'plugins', {
        configurable: true,
        get() {
          const real = safe(() => realGet.call(this), []);
          const reported = probe('plugins', real && real.length);
          if (reported === (real && real.length)) return real;
          const fake = Object.create(Object.getPrototypeOf(real) || Object.prototype);
          safe(() => Object.defineProperty(fake, 'length', { value: Number(reported) || 0 }));
          return fake;
        },
      });
    });

    // Intl timezone
    safe(() => {
      const proto = W.Intl && W.Intl.DateTimeFormat && W.Intl.DateTimeFormat.prototype;
      if (!proto || !proto.resolvedOptions) return;
      const orig = proto.resolvedOptions;
      proto.resolvedOptions = function () {
        const opts = orig.apply(this, arguments);
        const tz = probe('timezone', opts && opts.timeZone);
        if (opts && tz !== opts.timeZone) opts.timeZone = tz;
        return opts;
      };
    });

    // Date.prototype.getTimezoneOffset
    safe(() => {
      const orig = W.Date.prototype.getTimezoneOffset;
      W.Date.prototype.getTimezoneOffset = function () {
        return probe('tzOffset', orig.call(this));
      };
    });

    // Canvas readback: a deterministic per-page-load perturbation. Constant noise
    // is itself a stable fingerprint, so the offset is reseeded every load.
    const canvasSeed = Math.floor(Math.random() * 251) + 3;
    function noisy(id, canvas) {
      const p = policyOf(id);
      probe(id, 'readback');
      if (!cfg.spoofSignals || OFF || p.mode === 'real') return false;
      return true;
    }
    safe(() => {
      const proto = W.HTMLCanvasElement && W.HTMLCanvasElement.prototype;
      if (!proto) return;
      const origToDataURL = proto.toDataURL;
      const origToBlob = proto.toBlob;
      function perturb(canvas) {
        const ctx = safe(() => canvas.getContext('2d'), null);
        if (!ctx || !canvas.width || !canvas.height) return;
        safe(() => {
          const img = ctx.getImageData(0, 0, Math.min(canvas.width, 64), Math.min(canvas.height, 64));
          for (let i = 0; i < img.data.length; i += 4 * canvasSeed) {
            img.data[i] = img.data[i] ^ 1;
          }
          ctx.putImageData(img, 0, 0);
        });
      }
      proto.toDataURL = function () {
        if (noisy('canvas', this)) perturb(this);
        return origToDataURL.apply(this, arguments);
      };
      if (origToBlob) {
        proto.toBlob = function () {
          if (noisy('canvas', this)) perturb(this);
          return origToBlob.apply(this, arguments);
        };
      }
      const ctxProto = W.CanvasRenderingContext2D && W.CanvasRenderingContext2D.prototype;
      if (ctxProto && ctxProto.getImageData) {
        const origGet = ctxProto.getImageData;
        ctxProto.getImageData = function () {
          const data = origGet.apply(this, arguments);
          if (noisy('canvas', this.canvas) && data && data.data) {
            for (let i = 0; i < data.data.length; i += 4 * canvasSeed) data.data[i] = data.data[i] ^ 1;
          }
          return data;
        };
      }
    });

    // WebGL vendor/renderer — the two parameters every fingerprinter asks for.
    safe(() => {
      const UNMASKED_VENDOR = 37445;
      const UNMASKED_RENDERER = 37446;
      for (const name of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
        const proto = W[name] && W[name].prototype;
        if (!proto || !proto.getParameter) continue;
        const orig = proto.getParameter;
        proto.getParameter = function (p) {
          const real = safe(() => orig.call(this, p), undefined);
          if (p === UNMASKED_VENDOR || p === 0x1F00) return probe('webglVendor', real);
          if (p === UNMASKED_RENDERER || p === 0x1F01) return probe('webglRenderer', real);
          return real;
        };
      }
    });

    // AudioContext readback
    safe(() => {
      const proto = W.AnalyserNode && W.AnalyserNode.prototype;
      if (!proto || !proto.getFloatFrequencyData) return;
      const orig = proto.getFloatFrequencyData;
      proto.getFloatFrequencyData = function (arr) {
        const r = orig.apply(this, arguments);
        if (noisy('audio', null) && arr && arr.length) {
          for (let i = 0; i < arr.length; i += 37) arr[i] += (Math.random() - 0.5) * 1e-4;
        }
        return r;
      };
    });

    // Battery / connection: read-through, spoofable, never a hard block by default.
    safe(() => {
      if (!W.navigator.getBattery) return;
      const orig = W.navigator.getBattery.bind(W.navigator);
      W.navigator.getBattery = function () {
        probe('battery', 'queried');
        const p = policyOf('battery');
        if (!cfg.spoofSignals || p.mode === 'real') return orig();
        return Promise.resolve({
          charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1,
          addEventListener: noop, removeEventListener: noop,
        });
      };
    });
    safe(() => {
      const conn = W.navigator.connection;
      if (conn) hookProp(Object.getPrototypeOf(conn), conn, 'effectiveType', 'connection');
    });
  }

  /* ================================================================== *
   * Network interception — the cheapest fix is the request never firing
   * ================================================================== */

  function installNetwork() {
    // Captured before the wrapper below exists, so the property setter can write
    // an already-decided URL without running it through the gate a second time.
    const rawSetAttribute = W.Element.prototype.setAttribute;

    /* 1. Element creation: neutralize src before the request starts. */
    const createElement = W.Document.prototype.createElement;
    W.Document.prototype.createElement = function (tag, opts) {
      const el = createElement.call(this, tag, opts);
      const t = String(tag || '').toLowerCase();
      if (t === 'script' || t === 'iframe' || t === 'img' || t === 'link' || t === 'video' || t === 'audio' || t === 'source' || t === 'embed') {
        const attr = t === 'link' ? 'href' : 'src';
        let real = '';
        safe(() => {
          Object.defineProperty(el, attr, {
            configurable: true,
            // Native src/href getters return an absolute URL; code that compares
            // what it set against what it reads back depends on that.
            get() { return real ? safe(() => new URL(real, location.href).href, real) : ''; },
            set(v) {
              const g = gate(t, String(v));
              if (g.drop) { real = ''; return; }
              real = g.url;
              rawSetAttribute.call(el, attr, g.url);
            },
          });
        });
      }
      return el;
    };

    /* 2. setAttribute, for code that never touches the property. */
    const setAttribute = rawSetAttribute;
    W.Element.prototype.setAttribute = function (name, value) {
      const n = String(name || '').toLowerCase();
      if (n === 'src' || n === 'href' || n === 'data-src' || n === 'srcset') {
        const tag = this.tagName;
        if (tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'IMG' || tag === 'LINK' || tag === 'EMBED' || tag === 'SOURCE') {
          const g = gate(String(tag).toLowerCase(), String(value));
          if (g.drop) return;
          if (g.url !== String(value)) return setAttribute.call(this, name, g.url);
        }
      }
      return setAttribute.apply(this, arguments);
    };

    /* 3. Insertion guards, for nodes built via innerHTML or cloned. */
    function guardInsert(name) {
      const orig = W.Node.prototype[name];
      if (!orig) return;
      W.Node.prototype[name] = function (node) {
        try {
          if (node && node.nodeType === 1) {
            const tag = node.tagName;
            if (tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'LINK' || tag === 'EMBED') {
              const src = node.getAttribute && (node.getAttribute('src') || node.getAttribute('href'));
              if (src && isBlocked(src, String(tag).toLowerCase())) return node; // report success, insert nothing
            }
          }
        } catch (e) { /* fall through to the real insert */ }
        return orig.apply(this, arguments);
      };
    }
    guardInsert('appendChild');
    guardInsert('insertBefore');
    guardInsert('replaceChild');

    /* 4. fetch */
    const origFetch = W.fetch;
    if (typeof origFetch === 'function') {
      W.fetch = function (input, init) {
        const isReq = typeof input === 'object' && input && typeof input.url === 'string';
        const url = isReq ? input.url : String(input || '');
        const body = init && typeof init.body === 'string' ? init.body : undefined;
        const g = gate('fetch', url, body);
        // 200 with an empty body, not 204: a 204 cannot carry one, and callers
        // that branch on res.ok would otherwise take their failure path.
        if (g.drop) return Promise.resolve(new W.Response('', { status: 200, statusText: 'blocked' }));
        if (g.url !== url || (body !== undefined && g.body !== body)) {
          if (isReq) return origFetch.call(this, new W.Request(g.url, input), init);
          const nextInit = Object.assign({}, init);
          if (body !== undefined) nextInit.body = g.body;
          return origFetch.call(this, g.url, nextInit);
        }
        return origFetch.apply(this, arguments);
      };
    }

    /* 5. XMLHttpRequest.
     * Rewrites re-open the request, which drops headers set in between. That is
     * the right trade for a telemetry POST and would be the wrong one for an API
     * call — but an API call is first-party and never reaches this branch. */
    const origOpen = W.XMLHttpRequest.prototype.open;
    const origSend = W.XMLHttpRequest.prototype.send;
    W.XMLHttpRequest.prototype.open = function (method, url) {
      this.__woptArgs = [].slice.call(arguments);
      return origOpen.apply(this, arguments);
    };
    W.XMLHttpRequest.prototype.send = function (body) {
      const args = this.__woptArgs;
      if (args) {
        const url = String(args[1] || '');
        const g = gate('xhr', url, typeof body === 'string' ? body : undefined);
        if (g.drop) {
          safe(() => origOpen.call(this, args[0] || 'GET', 'data:text/plain,'));
          return origSend.call(this);
        }
        if (g.url !== url) {
          const next = args.slice();
          next[1] = g.url;
          safe(() => origOpen.apply(this, next));
        }
        if (typeof body === 'string' && g.body !== body) return origSend.call(this, g.body);
      }
      return origSend.apply(this, arguments);
    };

    /* 6. sendBeacon — the exit-time telemetry channel. */
    if (W.navigator && W.navigator.sendBeacon) {
      const origBeacon = W.navigator.sendBeacon.bind(W.navigator);
      W.navigator.sendBeacon = function (url, data) {
        const body = typeof data === 'string' ? data
          : (data instanceof W.URLSearchParams ? data.toString() : undefined);
        const g = gate('beacon', String(url), body);
        if (g.drop) return true;                       // claim success; nothing sent
        if (g.url !== String(url) || (body !== undefined && g.body !== body)) {
          return origBeacon(g.url, body !== undefined ? g.body : data);
        }
        return origBeacon.apply(null, arguments);
      };
    }

    /* 7. Long-lived channels. */
    if (cfg.blockSockets && W.WebSocket) {
      const RealWS = W.WebSocket;
      function FakeSocket() {
        this.readyState = 3; this.url = ''; this.bufferedAmount = 0;
        this.send = noop; this.close = noop;
        this.addEventListener = noop; this.removeEventListener = noop;
        this.onopen = this.onmessage = this.onerror = this.onclose = null;
      }
      const WSProxy = function (url, protocols) {
        if (isBlocked(String(url), 'websocket')) return new FakeSocket();
        return protocols === undefined ? new RealWS(url) : new RealWS(url, protocols);
      };
      WSProxy.prototype = RealWS.prototype;
      for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) WSProxy[k] = RealWS[k];
      safe(() => { W.WebSocket = WSProxy; });

      if (W.EventSource) {
        const RealES = W.EventSource;
        const ESProxy = function (url, init) {
          if (isBlocked(String(url), 'eventsource')) {
            return { readyState: 2, url: String(url), close: noop, addEventListener: noop, removeEventListener: noop };
          }
          return new RealES(url, init);
        };
        ESProxy.prototype = RealES.prototype;
        safe(() => { W.EventSource = ESProxy; });
      }
    }

    /* 8. Workers — a blocked tracker still costs a thread if it gets one. */
    if (cfg.blockWorkers) {
      function fakeWorker() {
        return {
          postMessage: noop, terminate: noop, addEventListener: noop, removeEventListener: noop,
          onmessage: null, onerror: null,
          port: { postMessage: noop, start: noop, close: noop, addEventListener: noop, removeEventListener: noop },
        };
      }
      for (const name of ['Worker', 'SharedWorker']) {
        const Real = W[name];
        if (!Real) continue;
        const Proxy2 = function (url, opts) {
          if (isBlocked(String(url), name.toLowerCase())) return fakeWorker();
          return opts === undefined ? new Real(url) : new Real(url, opts);
        };
        Proxy2.prototype = Real.prototype;
        safe(() => { W[name] = Proxy2; });
      }
      safe(() => {
        const sw = W.navigator.serviceWorker;
        if (!sw || !sw.register) return;
        const origRegister = sw.register.bind(sw);
        sw.register = function (url) {
          if (isBlocked(String(url), 'serviceworker')) {
            return Promise.resolve({
              scope: location.origin + '/', active: null, installing: null, waiting: null,
              update: () => Promise.resolve(), unregister: () => Promise.resolve(true),
              addEventListener: noop, removeEventListener: noop,
            });
          }
          return origRegister.apply(null, arguments);
        };
      });
    }

    /* 9. new Image() — the oldest tracking pixel there is. */
    safe(() => {
      const RealImage = W.Image;
      const ImageProxy = function (w, h) {
        const img = W.document.createElement('img');   // hooked above
        if (w !== undefined) img.width = w;
        if (h !== undefined) img.height = h;
        return img;
      };
      ImageProxy.prototype = RealImage.prototype;
      W.Image = ImageProxy;
    });

    /* 10. Popunders. */
    safe(() => {
      const origWinOpen = W.open;
      W.open = function (url) {
        if (url && isBlocked(String(url), 'window.open')) return null;
        return origWinOpen.apply(this, arguments);
      };
    });
  }

  /* ================================================================== *
   * Stubs — the site calls these directly; without them it throws
   * ================================================================== */

  /** Callable, chainable, never-throwing placeholder. */
  function makeStub() {
    return new Proxy(function () {}, {
      get(t, k) {
        if (k === 'then' || k === Symbol.toStringTag) return undefined;
        if (k === Symbol.toPrimitive || k === 'toString' || k === 'valueOf') return () => '';
        if (k === 'length') return 0;
        if (k === 'push' || k === 'unshift') return () => 0;
        if (k === 'cmd' || k === 'que' || k === 'queue') return { push: runNow, length: 0 };
        return makeStub();
      },
      set() { return true; },
      apply() { return makeStub(); },
      construct() { return makeStub(); },
      has() { return true; },
    });
  }

  /** Command queues expect their callbacks to run; silently dropping them hangs sites. */
  function runNow(fn) { safe(() => { if (typeof fn === 'function') fn(); }); return 0; }

  function lockStub(name, value) {
    try {
      Object.defineProperty(W, name, {
        configurable: false,
        get() { return value; },
        set() { /* ignore the real library if it ever loads */ },
      });
    } catch (e) {
      safe(() => { W[name] = value; });   // already locked by someone else
    }
  }

  function installStubs() {
    if (cfg.blockAds) {
      // Publisher-side ad managers, in rough order of market share.
      lockStub('nitroAds', {
        loaded: true, version: '0.0.0-stub', siteId: 0, geo: 'us', regionCode: 'US',
        abp: false, acceptable: true, gptSlots: [], blocklist: [],
        queue: { push: runNow, length: 0 },
        createAd: () => makeStub(), addUserToken: noop, clearUserTokens: noop,
        navigate: noop, setLevel: noop, stop: noop,
      });

      lockStub('googletag', {
        cmd: { push: runNow, length: 0 }, apiReady: false, pubadsReady: false,
        pubads: () => makeStub(), defineSlot: () => makeStub(), defineOutOfPageSlot: () => makeStub(),
        sizeMapping: () => makeStub(), enableServices: noop, display: noop, destroySlots: noop,
        companionAds: () => makeStub(), content: () => makeStub(), setAdIframeTitle: noop,
      });

      lockStub('pbjs', {
        que: { push: runNow }, cmd: { push: runNow }, libLoaded: false, version: 'v0.0.0-stub',
        requestBids: (o) => { safe(() => o && o.bidsBackHandler && o.bidsBackHandler({}, true)); },
        setConfig: noop, addAdUnits: noop, removeAdUnit: noop, getBidResponses: () => ({}),
        getHighestCpmBids: () => [], getAdserverTargeting: () => ({}), onEvent: noop, offEvent: noop,
        setTargetingForGPTAsync: noop, enableAnalytics: noop, aliasBidder: noop, getConfig: () => ({}),
      });

      lockStub('apstag', {
        init: noop, fetchBids: (o, cb) => runNow(() => cb && cb([])), setDisplayBids: noop,
        targetingKeys: () => [], _Q: [], punt: noop, rpa: noop, upa: noop, dpa: noop,
      });

      lockStub('confiant', makeStub());
      lockStub('__cmp', makeStub());
      safe(() => { W.adsbygoogle = W.adsbygoogle || []; W.adsbygoogle.push = runNow; W.adsbygoogle.loaded = true; });
      safe(() => { W.__uspapi = W.__uspapi || function (cmd, ver, cb) { runNow(() => cb && cb({ version: 1, uspString: '1---' }, true)); }; });
      // TCF: answer "no consent recorded" rather than leaving callbacks hanging.
      safe(() => {
        W.__tcfapi = function (cmd, ver, cb) {
          runNow(() => cb && cb({ gdprApplies: false, eventStatus: 'tcloaded', cmpStatus: 'loaded', tcString: '' }, true));
        };
      });
      safe(() => { W.__gpp = function (cmd, cb) { runNow(() => cb && cb({ gppString: '', applicableSections: [-1] }, true)); }; });
    }

    if (cfg.blockVideoAds) {
      lockStub('Primis', makeStub());
      // google.ima only. The `google` namespace is shared with Maps and reCAPTCHA,
      // so it is extended rather than replaced.
      safe(() => { W.google = W.google || {}; if (!W.google.ima) W.google.ima = makeStub(); });
    }

    if (cfg.blockAnalytics) {
      safe(() => { W.dataLayer = { push: (o) => { recordCall('dataLayer.push', o); return 0; }, length: 0 }; });
      safe(() => { W.ga = function () { recordCall('ga', arguments); }; W.ga.q = []; W.ga.l = Date.now(); });
      safe(() => { W.gtag = function () { recordCall('gtag', arguments); }; });
      safe(() => { W.google_tag_manager = makeStub(); });
      safe(() => { W._paq = { push: (o) => recordCall('matomo', o) }; });
      safe(() => { W.analytics = analyticsStub(); });          // Segment
      safe(() => { W.amplitude = makeStub(); });
      safe(() => { W.mixpanel = makeStub(); });
      safe(() => { W.posthog = makeStub(); });
      safe(() => { W.Sentry = makeStub(); });
      safe(() => { W.newrelic = makeStub(); W.NREUM = makeStub(); });
      safe(() => { W.COMSCORE = { beacon: noop }; W._comscore = { push: noop }; });
    }

    if (cfg.blockReplay) {
      safe(() => { W.hj = function () { recordCall('hotjar', arguments); }; W.hj.q = []; });
      safe(() => { W.clarity = function () { recordCall('clarity', arguments); }; });
      safe(() => { W.FS = Object.assign(function () {}, { identify: noop, setUserVars: noop, event: noop, shutdown: noop, restart: noop, log: noop, getCurrentSessionURL: () => '' }); });
      safe(() => { W.LogRocket = makeStub(); });
      safe(() => { W.smartlook = makeStub(); });
    }

    if (cfg.blockSocial) {
      safe(() => { W.fbq = function () { recordCall('fbq', arguments); }; W.fbq.queue = []; W.fbq.loaded = true; W._fbq = W.fbq; });
      safe(() => { W.ttq = Object.assign(function () {}, { track: (...a) => recordCall('ttq.track', a), page: noop, identify: noop, load: noop, instance: () => makeStub() }); });
      safe(() => { W.twq = function () { recordCall('twq', arguments); }; });
      safe(() => { W.rdt = function () { recordCall('rdt', arguments); }; });
      safe(() => { W.pintrk = function () { recordCall('pintrk', arguments); }; });
      safe(() => { W.snaptr = function () { recordCall('snaptr', arguments); }; });
      safe(() => { W.lintrk = function () { recordCall('lintrk', arguments); }; });
    }

    // Ad-block detection answers "everything is fine". Sites that gate content on
    // this get their answer without the ad stack ever loading.
    if (cfg.hideBlocking) {
      safe(() => { W.canRunAds = true; W.isAdBlockActive = false; W.adblockDetected = false; W.blockAdBlock = makeStub(); W.BlockAdBlock = makeStub(); });
    }
  }

  function analyticsStub() {
    const s = function () {};
    for (const m of ['track', 'page', 'identify', 'group', 'alias', 'ready', 'reset', 'load', 'trackLink', 'trackForm', 'debug', 'on', 'off', 'once']) {
      s[m] = function () { recordCall('segment.' + m, arguments); };
    }
    s.initialize = true;
    s.invoked = true;
    s.user = () => ({ id: () => null, traits: () => ({}), anonymousId: () => null });
    return s;
  }

  /** In-page SDK calls are telemetry too, even when no request leaves. */
  const calls = [];
  function recordCall(api, args) {
    if (!cfg.logTelemetry) return 0;
    const flat = [];
    safe(() => {
      const list = args && args.length !== undefined ? [].slice.call(args) : [args];
      for (let i = 0; i < list.length && i < 6; i++) {
        const v = list[i];
        if (v && typeof v === 'object') flatten(v, String(i), flat);
        else flat.push({ k: String(i), v: String(v), from: 'call' });
      }
    });
    calls.push({ id: ++seq, t: Date.now(), api, params: flat });
    if (calls.length > 200) calls.splice(0, calls.length - 200);
    return 0;
  }

  /* ================================================================== *
   * Cosmetic layer
   * ================================================================== */

  /**
   * Named, high-confidence selectors. These are safe to put in a stylesheet
   * because nothing else on the web uses them.
   */
  const AD_SELECTORS = [
    'ins.adsbygoogle',
    '[id^="google_ads_"]', '[id^="div-gpt-ad"]', '[id^="gpt-"]', '[id^="dfp-"]',
    '[id^="nn_"]', '[class^="nn_"]', '[id^="nitro"]',
    '[id^="ezoic-pub-ad"]', '[class*="ezoic-ad"]', '[id^="taboola-"]', '[id^="outbrain_widget"]',
    '[class^="OUTBRAIN"]', '[id^="mgid"]', '[id^="rcjsload"]', '[id^="zergnet"]',
    '[class*="adthrive-ad"]', '[class*="mv-ad-box"]', '[data-freestar-ad]',
    'iframe[id^="google_ads_iframe"]',
    'iframe[src*="doubleclick.net"]', 'iframe[src*="googlesyndication"]',
    'iframe[src*="safeframe"]', 'iframe[src*="amazon-adsystem"]',
    'iframe[src*="user_sync"]', 'iframe[src*="usync"]', 'iframe[src*="syncframe"]',
    'iframe[src*="adnxs"]', 'iframe[src*="criteo"]', 'iframe[src*="pubmatic"]',
    'a[href^="https://googleads.g.doubleclick.net"]',
  ];

  const VIDEO_AD_SELECTORS = [
    '[id*="primis" i]', '[class*="primis" i]',
    '[id^="sekindo"]', 'iframe[src*="sekindo"]',
    '#adContainerDiv', '#adVpaid', '#adIma', '#adDisplayBanner',
    '#adCover', '#dcAdCover', '#adBreakDiv', '#adBreakPreloader',
    '.video-ads', '.ima-ad-container', '[class*="connatix" i]', '[id*="vidazoo" i]',
  ];

  const CONSENT_SELECTORS = [
    '#onetrust-consent-sdk', '#onetrust-banner-sdk', '.onetrust-pc-dark-filter',
    '#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay',
    '.qc-cmp2-container', '.qc-cmp-cleanslate', '#usercentrics-root',
    '.truste_overlay', '.truste_box_overlay', '#truste-consent-track',
    '#didomi-host', '.didomi-popup-open', '#iubenda-cs-banner', '.cky-consent-container',
    '.osano-cm-window', '#cookiescript_injected', '#gdpr-consent-tool-wrapper',
    '[id*="sp_message_container"]', '[class*="cookie-banner"]', '[class*="cookie-consent"]',
    '[id*="cookie-banner"]', '[id*="cookie-consent"]', '[aria-label*="cookie" i][role="dialog"]',
  ];

  /**
   * Class/id tokens that only ever name an ad container. Matching is by whole
   * token after splitting on separators, so "download" and "gradient" never hit
   * while "ad-slot", "ad_wrapper" and "sidebarAd" all do.
   */
  const AD_TOKENS = new Set([
    'ad', 'ads', 'adv', 'advert', 'adverts', 'advertisement', 'advertising',
    'adunit', 'adunits', 'adslot', 'adslots', 'adbox', 'adzone', 'adspace',
    'adwrapper', 'adcontainer', 'adholder', 'adarea', 'adbanner', 'adsense',
    'adtag', 'adplacement', 'advertorial', 'googlead', 'googleads', 'dfp', 'dfpad',
    'mpu', 'skyscraper', 'billboard', 'interstitial', 'preroll', 'midroll',
    'taboola', 'outbrain', 'mgid', 'revcontent', 'zergnet', 'adsbygoogle',
  ]);

  // Separators, plus the camelCase boundary — "sidebarAd" has to yield "ad".
  const TOKEN_SPLIT = /[^a-zA-Z0-9]+|(?<=[a-z0-9])(?=[A-Z])/;

  function tokensOf(el) {
    const raw = ((el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '')).trim();
    if (!raw) return null;
    return raw.split(/\s+/).join(' ').split(TOKEN_SPLIT).map((t) => t.toLowerCase()).filter(Boolean);
  }

  function hasAdToken(el) {
    const toks = tokensOf(el);
    if (!toks) return false;
    for (const t of toks) if (AD_TOKENS.has(t)) return true;
    return false;
  }

  /**
   * The generic matcher, and the reason this works on an untuned site. A name
   * match alone is not enough: ad-block detectors plant an empty bait element
   * named exactly like an ad slot and measure whether it got hidden. Real slots
   * either carry ad markup or reserve real space; bait does neither.
   */
  function looksLikeAd(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN' || tag === 'SCRIPT' || tag === 'STYLE') return false;
    if (!hasAdToken(el)) return false;
    if (el.querySelector('iframe,ins,embed,object')) return true;
    if (el.getAttribute('data-ad-client') || el.getAttribute('data-ad-slot') || el.getAttribute('data-google-query-id')) return true;
    if (!cfg.hideBlocking) return true;
    const r = safe(() => el.getBoundingClientRect(), null);
    if (!r) return false;
    return r.height >= 40 || r.width >= 200;      // bait is 1–10px; a slot is not
  }

  function addStyle(css, id) {
    const s = W.document.createElement('style');
    s.id = id;
    s.textContent = css;
    (W.document.head || W.document.documentElement).appendChild(s);
    return s;
  }

  function installStyles() {
    const css = [];
    if (cfg.hideSlots) {
      css.push(AD_SELECTORS.join(',') +
        '{display:none!important;min-height:0!important;height:0!important;margin:0!important;padding:0!important}');
    }
    if (cfg.blockVideoAds) css.push(VIDEO_AD_SELECTORS.join(',') + '{display:none!important}');
    if (cfg.killCookieBanner) {
      css.push(CONSENT_SELECTORS.join(',') + '{display:none!important}');
      css.push('html,body{overflow:auto!important}');   // consent walls lock scroll
    }
    if (cfg.noBlur) css.push('*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}');
    if (cfg.noWillChange) css.push('*{will-change:auto!important}');
    // content-visibility is applied per element in applyContentVis(), not here:
    // a blanket selector skips layout for things that were never off-screen and
    // guesses their intrinsic size, which is how this optimization causes jumps.
    if (cfg.killSticky) {
      css.push('header,nav,footer,aside,div{position:static!important}');
      css.push('[style*="position:fixed"],[style*="position: fixed"]{position:static!important}');
    } else if (cfg.unstickNav) {
      css.push('header,nav,[class*="navbar"],[class*="header"]{position:relative!important;top:auto!important}');
    }
    if (cfg.reduceMotion) {
      css.push('*,*::before,*::after{animation-duration:.001ms!important;animation-delay:0ms!important;' +
        'transition-duration:.001ms!important;transition-delay:0ms!important;scroll-behavior:auto!important}');
    }
    if (css.length) addStyle(css.join('\n'), 'wopt-style');

    if (cfg.preconnect && knownOrigins.length) {
      // Only origins this site was seen using on an earlier load, and only its
      // own — preconnecting to a third party would be the opposite of the point.
      for (const href of knownOrigins) {
        const l = W.document.createElement('link');
        l.rel = 'preconnect';
        l.href = href;
        l.crossOrigin = 'anonymous';
        (W.document.head || W.document.documentElement).appendChild(l);
      }
    }
  }

  /* ================================================================== *
   * DOM cleanup
   * ================================================================== */

  const KILL = (cfg.hideSlots ? AD_SELECTORS : [])
    .concat(cfg.blockVideoAds ? VIDEO_AD_SELECTORS : [])
    .concat(cfg.killCookieBanner ? CONSENT_SELECTORS : []).join(',');

  const BAD_MEDIA = /primis|sekindo|doubleclick|googlesyndication|imasdk|p7cloud|spotx|innovid|connatix/i;

  function isEmptyish(el) {
    if (!el || el === W.document.body || el === W.document.documentElement) return false;
    if ((el.textContent || '').trim()) return false;
    if (el.querySelector('img,svg,canvas,video,input,button,a')) return false;
    return safe(() => el.getBoundingClientRect().height, 0) <= 4 || el.children.length === 0;
  }

  /** Ad slots sit inside wrappers that reserve height; drop those too. */
  function collapseWrapper(node) {
    let p = node.parentElement;
    for (let i = 0; i < 3 && p; i++) {
      if (p.id === 'app' || p.id === 'root' || p.tagName === 'MAIN' || p.tagName === 'BODY') break;
      if (isEmptyish(p)) p.style.setProperty('display', 'none', 'important');
      p = p.parentElement;
    }
  }

  /**
   * Remove third-party iframes outright. The single biggest memory win: each
   * surviving frame is its own JS realm holding several MB plus timers.
   */
  function reapFrames(root) {
    if (!cfg.reapFrames || !root.querySelectorAll) return;
    for (const f of root.querySelectorAll('iframe')) {
      const src = f.getAttribute('src') || f.src || '';
      if (!src || src.indexOf('about:') === 0) continue;   // the site's own, usually
      let host;
      try { host = new URL(src, location.href).hostname.toLowerCase(); } catch (e) { continue; }
      if (registrable(host) === SELF) continue;
      if (hostIn(host, ALLOW_HOSTS) || hostIn(host, userAllow)) continue;
      const d = decide(src);
      // Unknown third-party frames stay unless they were classified as ad traffic;
      // an embedded map or comment widget is not ours to remove.
      if (!d || !d.blocked) continue;
      f.remove();
      framesReaped++;
      tally(host, true);
    }
  }

  let genericKilled = 0;

  function scrub(root) {
    if (!root || root.nodeType !== 1) return;

    let nodes = [];
    safe(() => {
      if (root.matches && root.matches(KILL)) nodes.push(root);
      if (root.querySelectorAll) nodes = nodes.concat([].slice.call(root.querySelectorAll(KILL)));
    });

    for (const n of nodes) {
      if (n.__woptKilled) continue;
      n.__woptKilled = true;
      collapseWrapper(n);
      n.remove();
    }

    // Generic pass: anything shaped like an ad container on a site nobody tuned.
    if (cfg.genericCosmetic && cfg.hideSlots && root.querySelectorAll) {
      const candidates = safe(() => root.querySelectorAll('div,section,aside,ins,figure'), []);
      let checked = 0;
      for (const el of candidates) {
        if (++checked > 400) break;          // bounded; the observer will catch the rest
        if (el.__woptSeen) continue;
        el.__woptSeen = true;
        if (!looksLikeAd(el)) continue;
        el.__woptKilled = true;
        collapseWrapper(el);
        el.remove();
        genericKilled++;
      }
    }

    reapFrames(root);
    applyContentVis(root);

    if (cfg.blockVideoAds && root.querySelectorAll) {
      for (const v of root.querySelectorAll('video')) {
        const src = v.currentSrc || v.src || '';
        if (BAD_MEDIA.test(src)) {
          safe(() => { v.pause(); v.removeAttribute('src'); v.load(); });
          v.remove();
        }
      }
    }

    if (cfg.noAutoplay && root.querySelectorAll) {
      for (const v of root.querySelectorAll('video[autoplay]')) {
        v.removeAttribute('autoplay');
        v.autoplay = false;
        safe(() => { if (!v.paused) v.pause(); });
      }
    }

    if (cfg.lazyMedia && root.querySelectorAll) {
      for (const img of root.querySelectorAll('img:not([data-wopt])')) {
        img.dataset.wopt = '1';
        img.decoding = 'async';
        // Above-the-fold images stay eager so first paint does not regress.
        if (!img.getAttribute('loading') && safe(() => img.getBoundingClientRect().top, 0) > innerHeight) {
          img.loading = 'lazy';
        }
      }
      for (const f of root.querySelectorAll('iframe:not([loading])')) f.loading = 'lazy';
      for (const v of root.querySelectorAll('video:not([data-wopt])')) {
        v.dataset.wopt = '1';
        if (!v.hasAttribute('preload') || v.preload === 'auto') v.preload = 'none';
      }
    }

    if (cfg.killOverlays) removeOverlays(root);
    if (cfg.stripParams || cfg.unwrapLinks) cleanLinks(root);
  }

  /**
   * Skip layout and paint for repeated cards that are well below the fold — the
   * feed, the comment list, the sidebar of related posts. Applied per element
   * with a measured intrinsic size, so nothing on screen changes and the
   * scrollbar does not jump. One sibling is measured and the rest inherit it.
   */
  const cvDone = new WeakSet();

  function applyContentVis(root) {
    if (!cfg.contentVis || !root.querySelectorAll) return;
    const containers = safe(() => root.querySelectorAll('ul,ol,section,div,main'), []);
    const floor = innerHeight * 1.5;
    let checked = 0;
    for (const parent of containers) {
      if (++checked > 60) break;
      if (cvDone.has(parent)) continue;
      const kids = parent.children;
      if (kids.length < 8) continue;
      cvDone.add(parent);
      const tag = kids[0].tagName;
      let uniform = true;
      for (let i = 1; i < kids.length; i++) if (kids[i].tagName !== tag) { uniform = false; break; }
      if (!uniform) continue;
      const sample = safe(() => kids[0].getBoundingClientRect().height, 0);
      if (!sample || sample < 24) continue;      // rows too small to be worth it
      const size = Math.round(sample) + 'px';
      for (const kid of kids) {
        if (cvDone.has(kid)) continue;
        const top = safe(() => kid.getBoundingClientRect().top, 0);
        if (top < floor) continue;
        cvDone.add(kid);
        kid.style.setProperty('content-visibility', 'auto');
        kid.style.setProperty('contain-intrinsic-size', 'auto ' + size);
      }
    }
  }

  /**
   * Modal walls: fixed, viewport-filling, high z-index, and holding the scroll
   * lock. Matching on behaviour rather than class names is what makes this
   * portable — every site names its paywall something different.
   */
  function removeOverlays(root) {
    if (!root.querySelectorAll) return;
    const vw = innerWidth, vh = innerHeight;
    const candidates = safe(() => root.querySelectorAll('div,section,aside'), []);
    let checked = 0;
    for (const el of candidates) {
      if (++checked > 300) break;
      if (el.__woptOverlay) continue;
      const cs = safe(() => getComputedStyle(el), null);
      if (!cs || (cs.position !== 'fixed' && cs.position !== 'sticky')) continue;
      const z = parseInt(cs.zIndex, 10) || 0;
      if (z < 100) continue;
      const r = safe(() => el.getBoundingClientRect(), null);
      if (!r) continue;
      const covers = r.width >= vw * 0.75 && r.height >= vh * 0.5;
      if (!covers) continue;
      el.__woptOverlay = true;
      el.style.setProperty('display', 'none', 'important');
    }
    // Whatever the modal locked, unlock.
    for (const el of [W.document.documentElement, W.document.body]) {
      if (!el) continue;
      const cs = safe(() => getComputedStyle(el), null);
      if (cs && (cs.overflow === 'hidden' || cs.position === 'fixed')) {
        el.style.setProperty('overflow', 'auto', 'important');
        el.style.setProperty('position', 'static', 'important');
      }
    }
  }

  /* ---- link hygiene ---------------------------------------------------- */

  const TRACK_PARAMS = /^(utm_[a-z_]+|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|mc_[ce]id|igshid|twclid|ttclid|yclid|_ga|_gl|ref_src|ref_url|scid|si|s_kwcid|vero_id|oly_[a-z_]+|hsa_[a-z]+|pk_[a-z]+|mtm_[a-z]+|epik|irclickid|cjevent|trk_[a-z]+)$/i;

  function stripUrl(href) {
    let changed = false;
    const out = safe(() => {
      const u = new URL(href, location.href);
      const keys = [];
      u.searchParams.forEach((v, k) => keys.push(k));
      for (const k of keys) if (TRACK_PARAMS.test(k)) { u.searchParams.delete(k); changed = true; }
      return u.href;
    }, href);
    return changed ? out : href;
  }

  /** Redirector links carry the destination in a query param; use it directly. */
  const REDIRECT_KEYS = ['url', 'u', 'q', 'target', 'dest', 'destination', 'redirect', 'redirect_uri', 'r', 'to', 'link'];

  function unwrapUrl(href) {
    return safe(() => {
      const u = new URL(href, location.href);
      if (registrable(u.hostname.toLowerCase()) === SELF) return href;
      for (const k of REDIRECT_KEYS) {
        const v = u.searchParams.get(k);
        if (!v || v.length < 12) continue;
        if (!/^https?%3A|^https?:\/\//i.test(v)) continue;
        const inner = safe(() => new URL(decodeURIComponent(v)).href, null);
        if (inner) return inner;
      }
      return href;
    }, href);
  }

  function cleanLinks(root) {
    if (!root.querySelectorAll) return;
    const links = safe(() => root.querySelectorAll('a[href]:not([data-wopt-l])'), []);
    let checked = 0;
    for (const a of links) {
      if (++checked > 500) break;
      a.dataset.woptL = '1';
      const href = a.getAttribute('href');
      if (!href || href[0] === '#' || /^(javascript|mailto|tel):/i.test(href)) continue;
      let next = href;
      if (cfg.unwrapLinks) next = unwrapUrl(next);
      if (cfg.stripParams) next = stripUrl(next);
      if (next !== href) a.setAttribute('href', next);
      // Ping attributes are a beacon in HTML form.
      if (a.hasAttribute('ping')) a.removeAttribute('ping');
    }
  }

  /** The address bar itself, once, on load and on every SPA navigation. */
  function stripLocation() {
    if (!cfg.stripParams || !location.search) return;
    const next = stripUrl(location.href);
    if (next !== location.href) safe(() => history.replaceState(history.state, '', next));
  }

  /* ================================================================== *
   * Runtime behaviour
   * ================================================================== */

  /** Does this call originate inside code we already decided to block? */
  function callerIsTracked() {
    const stack = safe(() => new Error().stack, '') || '';
    if (!stack) return false;
    const urls = stack.match(/https?:\/\/[^\s)'"]+/g);
    if (!urls) return false;
    for (const u of urls) {
      const d = decide(u.replace(/:\d+:\d+$/, ''));
      if (d && d.blocked) return true;
    }
    return false;
  }

  let timersThrottled = 0;

  function installRuntime() {
    /* Background tab: nothing off-screen deserves a decoder or a compositor. */
    if (cfg.pauseHidden) {
      let pausedStyle = null;
      W.document.addEventListener('visibilitychange', () => {
        if (W.document.hidden) {
          for (const v of W.document.querySelectorAll('video,audio')) {
            if (!v.paused) { v.__woptAutoPaused = true; safe(() => v.pause()); }
          }
          if (!pausedStyle) {
            pausedStyle = addStyle('*,*::before,*::after{animation-play-state:paused!important}', 'wopt-paused');
          }
        } else {
          for (const v of W.document.querySelectorAll('video,audio')) {
            if (v.__woptAutoPaused) { v.__woptAutoPaused = false; safe(() => v.play().catch(noop)); }
          }
          if (pausedStyle) { pausedStyle.remove(); pausedStyle = null; }
        }
      });
    }

    /* Sub-second polling from blocked code, clamped rather than dropped: a
     * dropped timer can hang a state machine, a slow one only makes it late. */
    if (cfg.throttleTimers) {
      const origInterval = W.setInterval;
      W.setInterval = function (fn, delay) {
        if (typeof delay === 'number' && delay < 1000 && callerIsTracked()) {
          timersThrottled++;
          const args = [].slice.call(arguments);
          args[1] = 5000;
          return origInterval.apply(this, args);
        }
        return origInterval.apply(this, arguments);
      };
    }

    /* Scroll/touch handlers that block paint, made passive when the caller did
     * not state a preference. An explicit {passive:false} is left alone. */
    if (cfg.passiveEvents) {
      const PASSIVE = { scroll: 1, wheel: 1, mousewheel: 1, touchstart: 1, touchmove: 1 };
      const orig = W.EventTarget.prototype.addEventListener;
      W.EventTarget.prototype.addEventListener = function (type, fn, options) {
        if (PASSIVE[type] && options === undefined &&
            (this === W || this === W.document || this === W.document.body)) {
          return orig.call(this, type, fn, { passive: true });
        }
        return orig.apply(this, arguments);
      };
    }

    /* Exit handlers. "unload" alone disqualifies a page from bfcache, and it is
     * where exit beacons live; "beforeunload" is dropped only for tracked code,
     * because a first-party one is usually an unsaved-changes prompt. */
    if (cfg.unloadGuard) {
      const orig = W.EventTarget.prototype.addEventListener;
      W.EventTarget.prototype.addEventListener = function (type, fn, options) {
        if (type === 'unload') return;
        if (type === 'beforeunload' && callerIsTracked()) return;
        if (type === 'pagehide' && callerIsTracked()) return;
        return orig.apply(this, arguments);
      };
      safe(() => { Object.defineProperty(W, 'onunload', { configurable: true, get: () => null, set: noop }); });
    }
  }

  /* ---- cookies --------------------------------------------------------- */

  const TRACK_COOKIE_RE = /^(_ga|_gid|_gat|_gcl_[a-z]+|_fbp|_fbc|_uetsid|_uetvid|_hj[A-Za-z]*|_clck|_clsk|_scid|_ttp|_pin_unauth|_rdt_uuid|__qca|__gads|__gpi|__eoi|IDE|test_cookie|panoramaId[a-z_]*|cto_[a-z]+|MUID|_pk_id[.\w]*|amplitude_[a-z_]*|mp_[0-9a-f]+_mixpanel|ajs_[a-z_]+|__hs[a-z_]+|hubspotutk)/i;

  const cookieWrites = [];      // { name, value, blocked, t }

  function installCookieFilter() {
    const d = safe(() => Object.getOwnPropertyDescriptor(W.Document.prototype, 'cookie'), null);
    if (!d || !d.set || !d.configurable) return;
    safe(() => {
      Object.defineProperty(W.Document.prototype, 'cookie', {
        configurable: true,
        enumerable: d.enumerable,
        get() { return d.get.call(this); },
        set(v) {
          const str = String(v);
          const name = str.split('=')[0].trim();
          const tracked = TRACK_COOKIE_RE.test(name);
          if (cfg.logTelemetry && tracked) {
            cookieWrites.push({ name, value: str.split('=').slice(1).join('=').split(';')[0], blocked: !!cfg.filterCookies, t: Date.now() });
            if (cookieWrites.length > 120) cookieWrites.shift();
          }
          if (cfg.filterCookies && tracked && !OFF) return;
          return d.set.call(this, v);
        },
      });
    });
  }

  /** Storage tab contents: what identity is currently parked in this origin. */
  function trackedStorage() {
    const out = [];
    safe(() => {
      for (const chunk of String(W.document.cookie || '').split(';')) {
        const i = chunk.indexOf('=');
        if (i < 1) continue;
        const name = chunk.slice(0, i).trim();
        if (!TRACK_COOKIE_RE.test(name)) continue;
        out.push({ where: 'cookie', name, value: chunk.slice(i + 1).trim() });
      }
    });
    safe(() => {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(NS + ':') === 0) continue;
        if (!/(^_|ga|gtm|amplitude|mixpanel|segment|ajs_|hj|clarity|fbp|intercom|posthog|sentry|optimizely|vwo|track|analytics|uuid|device.?id|visitor)/i.test(k)) continue;
        out.push({ where: 'localStorage', name: k, value: String(localStorage.getItem(k) || '').slice(0, 300) });
      }
    });
    return out;
  }

  function writeStorage(where, name, value) {
    if (where === 'cookie') {
      // Written through the original setter so the filter cannot refuse our own edit.
      const d = safe(() => Object.getOwnPropertyDescriptor(W.Document.prototype, 'cookie'), null);
      const str = name + '=' + value + ';path=/';
      if (d && d.set) safe(() => d.set.call(W.document, str));
    } else {
      safe(() => localStorage.setItem(name, value));
    }
  }

  function clearStorage(where, name) {
    if (where === 'cookie') {
      const d = safe(() => Object.getOwnPropertyDescriptor(W.Document.prototype, 'cookie'), null);
      const expire = name + '=;path=/;expires=Thu, 01 Jan 1970 00:00:00 GMT';
      if (d && d.set) { safe(() => d.set.call(W.document, expire)); safe(() => d.set.call(W.document, expire + ';domain=.' + SELF)); }
    } else {
      safe(() => localStorage.removeItem(name));
    }
  }

  /* ================================================================== *
   * Observer wiring
   * ================================================================== */

  let pending = false;
  const observer = new MutationObserver((records) => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const r of records) for (const n of r.addedNodes) scrub(n);
    });
  });

  function startObserving() {
    scrub(W.document.documentElement);
    observer.observe(W.document.documentElement, { childList: true, subtree: true });
  }

  function installDom() {
    if (W.document.documentElement) startObserving();
    else W.document.addEventListener('readystatechange', startObserving, { once: true });

    W.document.addEventListener('DOMContentLoaded', () => { scrub(W.document.documentElement); stripLocation(); });
    W.addEventListener('load', () => setTimeout(() => scrub(W.document.documentElement), 500));

    // Late-injected frames — cookie syncs arrive seconds after load. Cheap enough
    // that a slow interval covers it, and it stops entirely while hidden.
    setInterval(() => {
      if (W.document.hidden) return;
      reapFrames(W.document);
    }, 5000);

    // SPA route changes.
    for (const m of ['pushState', 'replaceState']) {
      const orig = W.history[m];
      if (!orig) continue;
      W.history[m] = function () {
        const r = orig.apply(this, arguments);
        setTimeout(() => { scrub(W.document.documentElement); stripLocation(); }, 100);
        return r;
      };
    }
    W.addEventListener('popstate', () => setTimeout(() => scrub(W.document.documentElement), 100));
    stripLocation();
  }

  /* ================================================================== *
   * Stats + HUD
   * ================================================================== */

  function stats() {
    const mem = W.performance && W.performance.memory;
    return {
      heap: mem ? (mem.usedJSHeapSize / 1048576).toFixed(0) + ' MB' : 'n/a',
      frames: W.document.querySelectorAll('iframe').length,
      nodes: W.document.getElementsByTagName('*').length,
      blocked: blockedTotal,
      reaped: framesReaped,
      slots: genericKilled,
      edits: ruleHits,
      timers: timersThrottled,
      signals: sigStat.size,
    };
  }

  let hud = null;
  let hudTimer = null;

  function renderHud() {
    if (!hud) return;
    const s = stats();
    hud.textContent = 'heap ' + s.heap + ' · frames ' + s.frames + ' · nodes ' + s.nodes +
      ' · blocked ' + s.blocked + (s.edits ? ' · edited ' + s.edits : '');
  }

  function setHud(on) {
    if (on && !hud) {
      hud = W.document.createElement('div');
      hud.style.cssText =
        'position:fixed;left:8px;bottom:8px;z-index:2147483646;font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;' +
        'color:#9aa3b6;background:rgba(15,17,23,.88);border:1px solid #2a2e3a;border-radius:6px;padding:4px 8px;' +
        'pointer-events:none;white-space:nowrap';
      (W.document.body || W.document.documentElement).appendChild(hud);
      renderHud();
      hudTimer = setInterval(renderHud, 2000);
    } else if (!on && hud) {
      clearInterval(hudTimer);
      hud.remove();
      hud = null;
    }
  }

  /* ================================================================== *
   * Panel — settings on one tab, diagnostics on the rest
   * ================================================================== */

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const short = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const clock = (t) => new Date(t).toTimeString().slice(0, 8);

  const PANEL_CSS = `
    :host{all:initial}
    *{box-sizing:border-box}
    .panel{font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#e6e8ee;background:#14161c;
      border:1px solid #2a2e3a;border-radius:10px;width:min(460px,calc(100vw - 32px));
      box-shadow:0 12px 40px rgba(0,0,0,.55);overflow:hidden;display:flex;flex-direction:column;max-height:min(78vh,720px)}
    header{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#1b1e27;border-bottom:1px solid #2a2e3a}
    header h1{all:unset;font-weight:600;font-size:13px;flex:1}
    header .host{font:10px ui-monospace,Menlo,monospace;color:#7d8598}
    button{all:unset;cursor:pointer;color:#8b93a7;padding:2px 6px;border-radius:4px;font:inherit}
    button:hover{color:#fff;background:#252a36}
    button.on{color:#4a9eff}
    nav{display:flex;gap:2px;padding:6px 8px;background:#171a22;border-bottom:1px solid #2a2e3a;flex-wrap:wrap}
    nav button{font-size:12px;padding:3px 9px;border-radius:999px}
    nav button[aria-selected="true"]{background:#243044;color:#8fc2ff}
    nav .count{font-size:10px;color:#5f677a;margin-left:4px}
    .body{overflow:auto;padding:10px 12px;flex:1}
    h4{margin:12px 0 6px;font-size:10px;text-transform:uppercase;letter-spacing:.7px;color:#7d8598;font-weight:600}
    h4:first-child{margin-top:0}
    .row{display:flex;gap:9px;align-items:flex-start;padding:6px 0;border-bottom:1px solid #20242e}
    .row:last-child{border-bottom:0}
    label.row{cursor:pointer}
    .row input[type=checkbox]{margin-top:3px;accent-color:#4a9eff}
    .row b{display:block;font-weight:500}
    .row em{display:block;font-style:normal;color:#7d8598;font-size:11px}
    .row .pill{font-size:9px;color:#c8a04a;border:1px solid #4a3d1e;border-radius:3px;padding:0 4px;margin-left:6px;vertical-align:1px}
    .scope{display:flex;gap:6px;align-items:center;margin-bottom:10px;font-size:11px;color:#7d8598}
    .scope select,select,input[type=text],textarea{all:unset;background:#0f1218;border:1px solid #2a2e3a;border-radius:5px;
      padding:3px 6px;color:#e6e8ee;font:11px ui-monospace,Menlo,monospace;min-width:0}
    input[type=text]{width:100%}
    textarea{width:100%;min-height:56px;white-space:pre;overflow:auto;display:block}
    select{cursor:pointer}
    table{width:100%;border-collapse:collapse;font-size:11px}
    td,th{text-align:left;padding:3px 5px;vertical-align:top;border-bottom:1px solid #1d212a}
    th{color:#7d8598;font-weight:500;font-size:10px;text-transform:uppercase;letter-spacing:.5px}
    tr.blocked td:nth-child(2){color:#e2708a}
    tr.edited td:nth-child(2){color:#c8a04a}
    td.mono,.mono{font-family:ui-monospace,Menlo,monospace}
    .why{color:#5f677a}
    .entry{cursor:pointer}
    .entry:hover td{background:#181c24}
    .detail{background:#11131a}
    .detail td{padding:6px 8px}
    .kv{display:grid;grid-template-columns:minmax(80px,34%) 1fr auto;gap:3px 8px;align-items:center}
    .kv .k{color:#8fc2ff;font-family:ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
    .kv .v{font-family:ui-monospace,Menlo,monospace;color:#c3c8d4;overflow-wrap:anywhere}
    .kv input{font-size:10px}
    .stat{display:flex;flex-wrap:wrap;gap:10px;font:11px ui-monospace,Menlo,monospace;color:#9aa3b6;
      background:#11131a;border:1px solid #232733;border-radius:7px;padding:7px 9px;margin-bottom:10px}
    .stat i{font-style:normal;color:#4a9eff}
    .bar{display:flex;gap:6px;align-items:center;margin:8px 0}
    .bar input[type=text]{flex:1}
    .tag{font-size:9px;border-radius:3px;padding:0 4px;border:1px solid #2a2e3a;color:#7d8598}
    .foot{padding:7px 12px;font-size:10px;color:#6b7385;background:#11131a;border-top:1px solid #2a2e3a;
      display:flex;justify-content:space-between;gap:8px}
    .empty{color:#5f677a;font-size:11px;padding:10px 0}
    .danger:hover{color:#ff8fa3}
    .grow{flex:1}
  `;

  const TABS = [
    ['settings', 'Settings'],
    ['signals', 'Signals'],
    ['traffic', 'Traffic'],
    ['rules', 'Rules'],
    ['storage', 'Storage'],
  ];

  let panelHost = null;
  let root = null;
  let tab = 'settings';
  let scopeSite = false;
  let expanded = null;      // ledger entry id whose payload is open
  let filter = '';
  let showAllSignals = false;

  function openPanel(which) {
    if (which) tab = which;
    if (panelHost) { render(); return; }
    panelHost = W.document.createElement('div');
    panelHost.style.cssText = 'position:fixed;inset:auto 16px 16px auto;z-index:2147483647';
    root = panelHost.attachShadow({ mode: 'open' });
    (W.document.body || W.document.documentElement).appendChild(panelHost);
    render();
  }

  function closePanel() {
    if (!panelHost) return;
    panelHost.remove();
    panelHost = null;
    root = null;
  }

  function togglePanel(which) {
    if (panelHost && (!which || which === tab)) return closePanel();
    openPanel(which);
  }

  function render() {
    if (!root) return;
    const s = stats();
    root.innerHTML =
      '<style>' + PANEL_CSS + '</style>' +
      '<div class="panel">' +
        '<header>' +
          '<h1>Web Optimizer</h1>' +
          '<span class="host">' + esc(HOST) + '</span>' +
          '<button id="power" class="' + (OFF ? '' : 'on') + '" title="' + (OFF ? 'Enable on this site' : 'Disable on this site') + '">' + (OFF ? '○' : '●') + '</button>' +
          '<button id="close" title="Close">✕</button>' +
        '</header>' +
        '<nav>' + TABS.map(([id, name]) =>
          '<button data-tab="' + id + '" aria-selected="' + (tab === id) + '">' + name + tabCount(id) + '</button>').join('') +
        '</nav>' +
        '<div class="body">' + viewFor(tab) + '</div>' +
        '<div class="foot"><span>heap <b class="mono">' + s.heap + '</b> · frames ' + s.frames + ' · nodes ' + s.nodes + '</span>' +
        '<span>' + s.blocked + ' blocked · ' + s.reaped + ' frames · ' + s.edits + ' edits</span></div>' +
      '</div>';

    root.getElementById('close').onclick = closePanel;
    root.getElementById('power').onclick = () => { setSiteEnabled(OFF); location.reload(); };
    root.querySelectorAll('nav button').forEach((b) => {
      b.onclick = () => { tab = b.dataset.tab; expanded = null; render(); };
    });
    wireFor(tab);
  }

  function tabCount(id) {
    if (id === 'traffic') return '<span class="count">' + ledger.length + '</span>';
    if (id === 'rules') return rules.length ? '<span class="count">' + rules.length + '</span>' : '';
    if (id === 'signals') {
      const n = Object.keys(sigPolicy).filter((k) => sigPolicy[k] && sigPolicy[k].mode !== 'real').length;
      return n ? '<span class="count">' + n + '</span>' : '';
    }
    return '';
  }

  function viewFor(id) {
    if (id === 'settings') return viewSettings();
    if (id === 'signals') return viewSignals();
    if (id === 'traffic') return viewTraffic();
    if (id === 'rules') return viewRules();
    if (id === 'storage') return viewStorage();
    return '';
  }

  function wireFor(id) {
    if (id === 'settings') return wireSettings();
    if (id === 'signals') return wireSignals();
    if (id === 'traffic') return wireTraffic();
    if (id === 'rules') return wireRules();
    if (id === 'storage') return wireStorage();
  }

  /* ---- settings -------------------------------------------------------- */

  function viewSettings() {
    let html = '<div class="scope"><span>Changes apply</span>' +
      '<select id="scope"><option value="global"' + (scopeSite ? '' : ' selected') + '>everywhere</option>' +
      '<option value="site"' + (scopeSite ? ' selected' : '') + '>on ' + esc(short(HOST, 28)) + ' only</option></select></div>';

    if (OFF) html += '<div class="empty">Disabled on this site — nothing is being blocked, rewritten or recorded. Use ● in the header to re-enable.</div>';

    for (const [group, keys] of GROUPS) {
      html += '<h4>' + group + '</h4>';
      for (const k of keys) {
        const overridden = Object.prototype.hasOwnProperty.call(siteCfg, k);
        html += '<label class="row"><input type="checkbox" data-k="' + k + '"' + (cfg[k] ? ' checked' : '') + '>' +
          '<span><b>' + esc(LABELS[k][0]) + (overridden ? '<span class="pill">site</span>' : '') + '</b>' +
          '<em>' + esc(LABELS[k][1]) + '</em></span></label>';
      }
    }

    html += '<h4>Extra hosts to block</h4><textarea id="ublock" spellcheck="false" placeholder="one hostname per line">' +
      esc(userBlock.join('\n')) + '</textarea>';
    html += '<h4>Never block these</h4><textarea id="uallow" spellcheck="false" placeholder="one hostname per line">' +
      esc(userAllow.join('\n')) + '</textarea>';
    html += '<div class="bar"><button id="savelists">Save lists</button><span class="grow"></span>' +
      '<button id="reset" class="danger">Reset all settings</button></div>' +
      '<div class="empty">Most toggles apply on reload. Alt+O opens settings, Alt+D opens traffic.</div>';
    return html;
  }

  function wireSettings() {
    const scope = root.getElementById('scope');
    if (scope) scope.onchange = () => { scopeSite = scope.value === 'site'; render(); };

    root.querySelectorAll('input[data-k]').forEach((box) => {
      box.onchange = () => {
        const k = box.dataset.k;
        setToggle(k, box.checked, scopeSite);
        if (k === 'showHud') setHud(box.checked);
        render();
      };
    });

    const save = root.getElementById('savelists');
    if (save) save.onclick = () => {
      const parse = (el) => String(el.value || '').split('\n').map((s) => s.trim().toLowerCase())
        .filter(Boolean).map((s) => s.replace(/^https?:\/\//, '').split('/')[0]);
      userBlock = parse(root.getElementById('ublock'));
      userAllow = parse(root.getElementById('uallow'));
      store.set('userBlock', userBlock);
      store.set('userAllow', userAllow);
      decisionCache.clear();
      render();
    };

    const reset = root.getElementById('reset');
    if (reset) reset.onclick = () => {
      store.set('cfg', {});
      store.set('site:' + HOST, {});
      store.set('signals', {});
      store.set('rules', []);
      location.reload();
    };
  }

  /* ---- signals --------------------------------------------------------- */

  function fmt(v) {
    if (v === undefined) return '—';
    if (Array.isArray(v)) return v.join(',');
    return String(v);
  }

  function viewSignals() {
    const read = [...sigStat.values()].filter((s) => s.reads).length;
    let html = '<div class="stat"><span>surfaces read <i>' + read + '</i></span>' +
      '<span>total reads <i>' + [...sigStat.values()].reduce((a, s) => a + s.reads, 0) + '</i></span>' +
      '<span>spoofed <i>' + Object.keys(sigPolicy).filter((k) => sigPolicy[k].mode !== 'real').length + '</i></span>' +
      '<span class="grow"></span><button id="allsig">' + (showAllSignals ? 'hide untouched' : 'show all ' + SIGNALS.length) + '</button></div>';

    if (!cfg.spoofSignals) html += '<div class="empty">Signal policies are off — values below are recorded but reported unchanged.</div>';

    // Default to what this page actually looked at. A surface nobody read is not
    // worth a decision, and the full list buries the handful that matter.
    const shown = SIGNALS.filter((def) => showAllSignals ||
      (sigStat.get(def.id) || {}).reads || policyOf(def.id).mode !== 'real');
    if (!shown.length) html += '<div class="empty">Nothing has been read yet on this page.</div>';

    let lastGroup = '';
    for (const def of shown) {
      if (def.group !== lastGroup) { html += '<h4>' + def.group + '</h4>'; lastGroup = def.group; }
      const st = sigStat.get(def.id) || { reads: 0 };
      const p = policyOf(def.id);
      const presets = (def.presets || []).map((v) => '<option value="' + esc(v) + '">').join('');
      html += '<div class="row"><span class="grow">' +
        '<b>' + esc(def.label) + ' <span class="tag">' + st.reads + ' read' + (st.reads === 1 ? '' : 's') + '</span></b>' +
        '<em class="mono">real: ' + esc(short(fmt(st.real), 64)) + '</em>' +
        (p.mode !== 'real' ? '<em class="mono" style="color:#c8a04a">reported: ' + esc(short(fmt(st.reported), 64)) + '</em>' : '') +
        '<span class="bar">' +
          '<select data-sig="' + def.id + '">' +
            ['real', 'spoof', 'random', 'block'].map((m) =>
              '<option value="' + m + '"' + (p.mode === m ? ' selected' : '') + '>' + m + '</option>').join('') +
          '</select>' +
          (def.type === 'noise' ? '<span class="why">noise added on readback</span>' :
            '<input type="text" data-sigv="' + def.id + '" list="pre-' + def.id + '" value="' + esc(p.value) + '" placeholder="value to report">' +
            '<datalist id="pre-' + def.id + '">' + presets + '</datalist>') +
        '</span></span></div>';
    }
    html += '<div class="empty">Values apply the next time the page reads them — reload to cover reads that happen at startup.</div>';
    return html;
  }

  function wireSignals() {
    const all = root.getElementById('allsig');
    if (all) all.onclick = () => { showAllSignals = !showAllSignals; render(); };
    root.querySelectorAll('select[data-sig]').forEach((sel) => {
      sel.onchange = () => {
        const id = sel.dataset.sig;
        const input = root.querySelector('input[data-sigv="' + id + '"]');
        setPolicy(id, sel.value, input ? input.value : '');
        render();
      };
    });
    root.querySelectorAll('input[data-sigv]').forEach((input) => {
      input.onchange = () => {
        const id = input.dataset.sigv;
        const sel = root.querySelector('select[data-sig="' + id + '"]');
        const mode = sel && sel.value !== 'real' ? sel.value : 'spoof';
        setPolicy(id, mode, input.value);
        render();
      };
    });
  }

  /* ---- traffic --------------------------------------------------------- */

  function viewTraffic() {
    const s = stats();
    let html = '<div class="stat">' +
      '<span>blocked <i>' + s.blocked + '</i></span>' +
      '<span>frames reaped <i>' + s.reaped + '</i></span>' +
      '<span>slots removed <i>' + s.slots + '</i></span>' +
      '<span>payloads edited <i>' + s.edits + '</i></span>' +
      '<span>timers slowed <i>' + s.timers + '</i></span></div>';

    html += '<div class="bar"><input type="text" id="filter" placeholder="filter by host, path or reason" value="' + esc(filter) + '">' +
      '<button id="clearlog">clear</button></div>';

    const f = filter.toLowerCase();
    const rows = ledger.filter((e) => !f || (e.host + e.path + e.why + e.kind).toLowerCase().indexOf(f) !== -1)
      .slice(-120).reverse();

    if (!rows.length) {
      html += '<div class="empty">Nothing recorded yet. Blocked requests always appear here; third-party requests that were allowed appear when "Record telemetry" is on.</div>';
    } else {
      html += '<table><tr><th>time</th><th>host</th><th>why</th></tr>';
      for (const e of rows) {
        const cls = e.blocked ? 'blocked' : (e.edited ? 'edited' : '');
        html += '<tr class="entry ' + cls + '" data-id="' + e.id + '">' +
          '<td class="mono">' + clock(e.t) + '</td>' +
          '<td class="mono">' + (e.blocked ? '✕ ' : (e.edited ? '✎ ' : '· ')) + esc(short(e.host, 30)) +
            '<div class="why mono">' + esc(short(e.path, 34)) + '</div></td>' +
          '<td class="why">' + esc(e.why) + '<div class="tag">' + esc(e.kind) + '</div></td></tr>';
        if (expanded === e.id) html += '<tr class="detail"><td colspan="3">' + detailFor(e) + '</td></tr>';
      }
      html += '</table>';
    }

    if (calls.length) {
      html += '<h4>In-page SDK calls</h4><table>';
      for (const c of calls.slice(-25).reverse()) {
        html += '<tr><td class="mono">' + clock(c.t) + '</td><td class="mono">' + esc(c.api) + '</td>' +
          '<td class="why mono">' + esc(short(c.params.map((p) => p.k + '=' + p.v).join(' '), 60)) + '</td></tr>';
      }
      html += '</table>';
    }
    return html;
  }

  function detailFor(e) {
    let html = '<div class="mono why" style="margin-bottom:6px;overflow-wrap:anywhere">' + esc(short(e.url, 300)) + '</div>';
    if (!e.params.length) html += '<div class="empty">No payload fields.</div>';
    else {
      html += '<div class="kv">';
      for (const p of e.params.slice(0, 60)) {
        html += '<span class="k">' + esc(short(p.k, 40)) + '</span>' +
          '<input type="text" data-field="' + esc(p.k) + '" data-host="' + esc(e.host) + '" value="' + esc(short(p.v, 200)) + '">' +
          '<button data-drop="' + esc(p.k) + '" data-host="' + esc(e.host) + '" title="Remove this field from future requests">✕</button>';
      }
      html += '</div><div class="empty">Edit a value and press Enter to create a rewrite rule for this host and field. ✕ strips the field instead.</div>';
    }
    html += '<div class="bar"><button data-block="' + esc(e.host) + '">block host</button>' +
      '<button data-allow="' + esc(e.host) + '">always allow</button>' +
      '<span class="grow"></span><button data-copy="' + e.id + '">copy URL</button></div>';
    return html;
  }

  function wireTraffic() {
    const f = root.getElementById('filter');
    if (f) {
      f.oninput = () => { filter = f.value; };
      f.onchange = () => { filter = f.value; render(); root.getElementById('filter').focus(); };
    }
    const clear = root.getElementById('clearlog');
    if (clear) clear.onclick = () => { ledger.length = 0; calls.length = 0; render(); };

    root.querySelectorAll('tr.entry').forEach((tr) => {
      tr.onclick = () => {
        const id = Number(tr.dataset.id);
        expanded = expanded === id ? null : id;
        render();
      };
    });

    root.querySelectorAll('.detail input[data-field]').forEach((input) => {
      input.onclick = (ev) => ev.stopPropagation();
      input.onkeydown = (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        addRule({ on: input.dataset.host, field: input.dataset.field, action: 'set', value: input.value });
        tab = 'rules';
        render();
      };
    });
    root.querySelectorAll('.detail button[data-drop]').forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        addRule({ on: b.dataset.host, field: b.dataset.drop, action: 'remove', value: '' });
        render();
      };
    });
    root.querySelectorAll('.detail button[data-block]').forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        if (userBlock.indexOf(b.dataset.block) === -1) userBlock.push(b.dataset.block);
        store.set('userBlock', userBlock);
        decisionCache.clear();
        render();
      };
    });
    root.querySelectorAll('.detail button[data-allow]').forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        if (userAllow.indexOf(b.dataset.allow) === -1) userAllow.push(b.dataset.allow);
        store.set('userAllow', userAllow);
        decisionCache.clear();
        render();
      };
    });
    root.querySelectorAll('.detail button[data-copy]').forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const e = ledger.find((x) => x.id === Number(b.dataset.copy));
        if (e) safe(() => W.navigator.clipboard.writeText(e.url));
      };
    });
  }

  /* ---- rules ----------------------------------------------------------- */

  function addRule(r) {
    rules.push(Object.assign({ on: '*', field: '*', action: 'set', value: '', enabled: true }, r));
    saveRules();
  }

  function viewRules() {
    let html = '<div class="empty">Rules edit requests that were <b>not</b> blocked — the telemetry you cannot drop without breaking the page. Host matches a substring or /regex/; field matches a query or body key, with a trailing * wildcard.</div>';
    html += '<table><tr><th></th><th>host</th><th>field</th><th>action</th><th>value</th><th></th></tr>';
    if (!rules.length) html += '<tr><td colspan="6" class="empty">No rules. Add one below, or create one from a payload field in the Traffic tab.</td></tr>';
    rules.forEach((r, i) => {
      html += '<tr>' +
        '<td><input type="checkbox" data-ren="' + i + '"' + (r.enabled !== false ? ' checked' : '') + '></td>' +
        '<td><input type="text" data-r="' + i + '" data-f="on" value="' + esc(r.on) + '"></td>' +
        '<td><input type="text" data-r="' + i + '" data-f="field" value="' + esc(r.field) + '"></td>' +
        '<td><select data-r="' + i + '" data-f="action">' + RULE_ACTIONS.map((a) =>
          '<option value="' + a + '"' + (r.action === a ? ' selected' : '') + '>' + a + '</option>').join('') + '</select></td>' +
        '<td><input type="text" data-r="' + i + '" data-f="value" value="' + esc(r.value) + '"' +
          (r.action === 'set' ? '' : ' disabled') + '></td>' +
        '<td><button class="danger" data-del="' + i + '">✕</button></td></tr>';
    });
    html += '</table>';
    html += '<div class="bar"><button id="addrule">+ add rule</button><span class="grow"></span>' +
      '<button id="exportrules">export</button><button id="importrules">import</button></div>';
    html += '<textarea id="rulesjson" spellcheck="false">' + esc(JSON.stringify(rules, null, 1)) + '</textarea>';
    return html;
  }

  function wireRules() {
    root.querySelectorAll('input[data-r],select[data-r]').forEach((el) => {
      el.onchange = () => {
        const r = rules[Number(el.dataset.r)];
        if (!r) return;
        r[el.dataset.f] = el.value;
        saveRules();
        if (el.dataset.f === 'action') render();
      };
    });
    root.querySelectorAll('input[data-ren]').forEach((el) => {
      el.onchange = () => { rules[Number(el.dataset.ren)].enabled = el.checked; saveRules(); };
    });
    root.querySelectorAll('button[data-del]').forEach((b) => {
      b.onclick = () => { rules.splice(Number(b.dataset.del), 1); saveRules(); render(); };
    });
    const add = root.getElementById('addrule');
    if (add) add.onclick = () => { addRule({}); render(); };
    const exp = root.getElementById('exportrules');
    if (exp) exp.onclick = () => safe(() => W.navigator.clipboard.writeText(JSON.stringify(rules)));
    const imp = root.getElementById('importrules');
    if (imp) imp.onclick = () => {
      const parsed = safe(() => JSON.parse(root.getElementById('rulesjson').value), null);
      if (Array.isArray(parsed)) { rules = parsed; saveRules(); render(); }
    };
  }

  /* ---- storage --------------------------------------------------------- */

  function viewStorage() {
    const items = trackedStorage();
    let html = '<div class="empty">Identifiers this origin is currently holding. Editing one changes what every script here reads from now on; clearing one makes the next visit look like a first visit.</div>';
    if (!items.length) html += '<div class="empty">Nothing tracked found in cookies or localStorage.</div>';
    else {
      html += '<table><tr><th>where</th><th>name</th><th>value</th><th></th></tr>';
      items.forEach((it, i) => {
        html += '<tr><td class="why">' + it.where.slice(0, 6) + '</td>' +
          '<td class="mono">' + esc(short(it.name, 24)) + '</td>' +
          '<td><input type="text" data-st="' + i + '" value="' + esc(it.value) + '"></td>' +
          '<td><button class="danger" data-stc="' + i + '">✕</button></td></tr>';
      });
      html += '</table>';
      html += '<div class="bar"><button id="randomizeids">randomize all</button>' +
        '<button id="clearall" class="danger">clear all</button></div>';
    }

    if (cookieWrites.length) {
      html += '<h4>Cookie writes seen this page</h4><table>';
      for (const c of cookieWrites.slice(-20).reverse()) {
        html += '<tr><td class="mono">' + clock(c.t) + '</td><td class="mono">' + esc(short(c.name, 24)) + '</td>' +
          '<td class="mono why">' + esc(short(c.value, 28)) + '</td>' +
          '<td class="why">' + (c.blocked ? 'refused' : 'stored') + '</td></tr>';
      }
      html += '</table>';
    }
    return html;
  }

  function wireStorage() {
    const items = trackedStorage();
    root.querySelectorAll('input[data-st]').forEach((input) => {
      input.onchange = () => {
        const it = items[Number(input.dataset.st)];
        if (it) writeStorage(it.where, it.name, input.value);
      };
    });
    root.querySelectorAll('button[data-stc]').forEach((b) => {
      b.onclick = () => {
        const it = items[Number(b.dataset.stc)];
        if (it) clearStorage(it.where, it.name);
        render();
      };
    });
    const rand = root.getElementById('randomizeids');
    if (rand) rand.onclick = () => { for (const it of items) writeStorage(it.where, it.name, randomValue(it.name)); render(); };
    const clr = root.getElementById('clearall');
    if (clr) clr.onclick = () => { for (const it of items) clearStorage(it.where, it.name); render(); };
  }

  /* ================================================================== *
   * Entry points
   * ================================================================== */

  W.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = String(e.key || '').toLowerCase();
    if (k === 'o') { e.preventDefault(); togglePanel('settings'); }
    else if (k === 'd') { e.preventDefault(); togglePanel('traffic'); }
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('⚙ Settings (Alt+O)', () => openPanel('settings'));
    GM_registerMenuCommand('📊 Diagnostics (Alt+D)', () => openPanel('traffic'));
    GM_registerMenuCommand('🎭 Signals', () => openPanel('signals'));
    GM_registerMenuCommand(OFF ? '▶ Enable on this site' : '⏸ Disable on this site', () => { setSiteEnabled(OFF); location.reload(); });
  }

  // Exposed for console use and for the test page; nothing on a real site reads it.
  safe(() => { W.__webOptimizer = { stats, ledger, calls, sigStat, sigPolicy, rules, open: openPanel, cfg }; });

  /* ---- boot ------------------------------------------------------------ */

  if (!OFF) {
    installSignals();     // first: fingerprint reads start immediately
    installNetwork();
    installStubs();
    installCookieFilter();
    installStyles();
    installRuntime();
    installDom();
    if (cfg.showHud) {
      if (W.document.body) setHud(true);
      else W.document.addEventListener('DOMContentLoaded', () => setHud(true), { once: true });
    }
  }
})();
