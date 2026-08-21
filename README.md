# Web Optimizer

A userscript that makes any site cheaper to run and quieter about you, with a
settings panel and a diagnostics panel that shows — and lets you rewrite — the
data the host collects.

It generalizes [`tracker-gg-optimizer.user.js`](https://github.com/bitcompromised/tracker.gg):
same techniques (request interception, SDK stubbing, iframe reaping, slot
collapsing, background quieting, perf HUD), but site-agnostic, with a heuristic
layer for networks nobody has named yet and a telemetry inspector on top.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) or Violentmonkey.
2. Open `web-optimizer.user.js` in the browser (or drag it onto the extension's
   dashboard) and confirm the install.
3. `Alt+O` opens settings, `Alt+D` opens the traffic log. Both are also in the
   userscript menu.

It runs at `document-start` on `*://*/*`, top frame only.

## How it works

**1. Requests that never fire.** Every third-party ad frame is its own JS realm
with its own heap, timers and rAF loops, so the cheapest optimization is the one
where the request never happens. Interception covers `src`/`href` assignment,
`setAttribute`, `appendChild`/`insertBefore`/`replaceChild`, `fetch`, `XHR`,
`sendBeacon`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`,
`serviceWorker.register`, `new Image()` and `window.open`.

Three things decide what gets blocked:

- **Named hosts** — ~290 ad servers, bidders, identity graphs, analytics
  endpoints, session recorders, social pixels and consent platforms.
- **Heuristics** — a third-party host or path that reads as ad/bid/sync/pixel
  traffic (`ads.`, `/prebid/`, `/usersync`, `/collect`, `prebid.js`, a `.gif`
  with an auction id in the query). This is what makes the script work on a site
  nobody has tuned it for. It never applies to first-party requests.
- **Your lists** — extra hosts to block, and hosts to never block, in Settings.

Everything is matched on the URL's hostname, never on the whole URL: ad requests
routinely carry the first-party domain inside their query string, and a
substring test would wave those through while blocking the site's own API.

**2. The site not throwing afterwards.** Pages call `nitroAds`, `googletag`,
`pbjs`, `apstag`, `fbq`, `gtag` and friends synchronously. Each blocked SDK gets
a callable, chainable, never-throwing stub whose command queues actually run
their callbacks, so nothing hangs waiting for an ad that will not arrive.
`__tcfapi`/`__uspapi`/`__gpp` answer "no consent recorded" instead of leaving
callbacks pending, and ad-block detection is answered with "everything is fine".

**3. What still gets through.** Whatever the host is allowed to send is
recorded — the fingerprint surfaces it read, the payloads it built from them,
the cookies it wrote — and can be rewritten in flight.

## Panels

| Tab | What it is |
| --- | --- |
| **Settings** | 32 toggles in six groups. The scope selector at the top decides whether a change applies everywhere or only on the current hostname; site overrides show a `site` pill. Also the custom block/allow lists and a per-site power button. |
| **Signals** | Every fingerprint surface, how many times this page read it, the real value, and what to report instead: `real`, `spoof`, `random` or `block`. Defaults to the surfaces that were actually read. |
| **Traffic** | Every request the script decided about, with the rule that decided it. Click one to see its payload broken into fields. |
| **Rules** | The rewrite rules, editable as a table or as JSON. |
| **Storage** | Tracking cookies and localStorage identifiers this origin currently holds, editable and clearable. |

### Rewriting what the host tracks

Blocking removes a request; a **rule** edits one you keep. That is the case that
matters for first-party telemetry — `/api/telemetry?uid=…` cannot be dropped
without breaking the site, but it does not have to carry your real id.

A rule is *host* × *field* × *action*:

- **host** — substring (`segment.io`), `/regex/`, or `*`
- **field** — a query or body key, exact or with a trailing `*` wildcard (`user*`)
- **action** — `set` (a literal value), `remove` (strip the field), `random`
  (a fresh id shaped like the one it replaces), `block` (drop the request)

Rules apply to the query string, form-encoded bodies and JSON bodies, including
nested keys. The fastest way to write one: open the request in **Traffic**, edit
the field's value inline and press Enter, or hit ✕ to strip it.

## Safety and breakage

- Ad-block bait is left alone. Detectors plant an empty element named like an ad
  slot and measure whether it got hidden, so the generic matcher only removes a
  named container that carries ad markup or reserves real space (≥40px tall).
- Heuristics never touch first-party requests, and CDNs, fonts, payments,
  captchas and video hosts are on a permanent allow list.
- If a site breaks: open **Traffic**, find the blocked request, click **always
  allow**. If it is worse than that, the ● in the header disables the script for
  that hostname entirely.
- `content-visibility` is applied per element to repeated cards well below the
  fold, with a measured intrinsic size — not as a blanket selector, which is how
  that optimization normally causes scroll jumps.

## Test page

```bash
node web-optimizer/test/serve.mjs
```

Open <http://localhost:8123>. The page imitates a monetized site: ad containers,
ad-block bait, a third-party ad frame next to a legitimate YouTube embed, a
pixel, a tag-manager script, `fetch`/XHR/beacon/WebSocket telemetry, a
first-party telemetry call, `dataLayer`/`fbq` calls, tracking cookies, and a
table of everything it managed to read about you. The server logs what actually
reaches it, so a rewrite rule can be verified from the other side.

Verified with it: ad containers removed while bait survives at 2px, the ad frame
reaped and the YouTube embed kept, tracking params stripped and redirector links
unwrapped, six blocked requests, spoofed user agent / core count / timezone read
back by the page, and a rule created from the Traffic tab turning
`uid=user-9f31` into `uid=not-your-business` on the wire.

## Limitations

- Top frame only (`@noframes`). Ads inside legitimate third-party iframes are
  not touched.
- Rewrite rules read string bodies; `Blob`/`FormData`/binary payloads are logged
  as opaque and passed through unchanged.
- A rewritten XHR is re-opened, which drops headers set between `open()` and
  `send()`. That is the right trade for a telemetry POST and never applies to a
  first-party API call, which does not reach that branch.
- Signal policies apply the next time the page reads a surface. Reads that
  happen before you change the policy — most of them, on a fingerprinting
  script — need a reload.
- This reduces passive tracking; it is not anonymity. A logged-in session
  identifies you regardless of what any of these panels say.
