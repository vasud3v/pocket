# Fast, smooth video playback for MewPocket

**Scope.** Why video "buffers and does not prefetch", whether Hugging Face CDN is being used, and a concrete delivery + client design for instant playback. Written December 2026 (late 2026). The only app code referenced here is the current tree; nothing in this document changes application code.

**Evidence labels used below**

- **Observed** — measured from this deployment or read in this repository.
- **Documented** — an official/primary source, linked inline.
- **Judgement** — an engineering recommendation based on the two.

The user-facing answer up front: **yes, the Hugging Face CDN is already in use for files stored on HF**, and the current redirect design is the right shape. The buffering is mostly a **client prefetch/ABR/player-buffer scheduling problem**, not a missing Cloudflare cache rule. Cloudflare cannot cache HF media bytes for us because it never carries them.

---

## 1. Executive summary

1. **HF CDN is already on the byte path (Observed).** A public-bucket request to `/files/<name>?stream=1` gets a `302` from our Express app to the bucket's `resolve` URL, which redirects to `https://us.aws.cdn.hf.co/xet-bridge-us/...` and serves `206 Partial Content` with `Accept-Ranges: bytes` and CORS (`server.js:1370-1396`; live probe). The app origin resolves and redirects; it does not carry the video bytes for public HF buckets.
2. **The 302 hop is useful and safe (Observed + Documented).** For a public HF object our 302 is served with `Cache-Control: public, max-age=<ttl used, capped at 300 s>`; browsers can cache it (and Cloudflare can, if the zone marks `/files/*` cache-eligible), and a cached redirect is reused across subsequent `Range` requests. HF's `resolve` response itself is `no-store`, so bypassing our app by linking straight to `huggingface.co/.../resolve/...` would cost a fresh resolve per range. Keep the app hop. [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html)
3. **No Cloudflare cache rule can store HF bytes**, because after the 302 the browser connects to `*.hf.co`, outside our zone. Rules for `/files/*` only affect our redirects (public bucket) or bytes that our Worker/Node proxy. Do not add HF-specific cache rules. If the existing `/files/*` cache rule caches redirects, make sure query parameters that select a variant (`q`, `stream`, `hls`, `v`, `codec`, `original`) are **not** stripped from the cache key.
4. **Prefetch today is opportunistic, not guaranteed.** The Service Worker has a real 4 MiB chunk cache, but it only warms after a UI intent message; a cold first play still waits on network, and files over the 64 MiB cache cap only ever get a prefix. It also picks the **highest** HLS variant to prefetch, which can waste scarce bandwidth. That is the gap that most needs fixing.
5. **Playback structure is close, but the player tuning and rendition policy are under-used.** HLS with fragmented MP4, 4-second segments and `EXT-X-BYTERANGE` already exists (`src/hls.js`), with fallback to progressive. The hls.js instance only sets `maxBufferLength: 30` and `backBufferLength: 30` (`public/player-init.js:427`). It does not cap level to viewport size, prefetch the first fragment, or use a lengthier buffer on fast connections.

**Top five fixes, in order:**

| # | Fix | Why it helps | Where |
|---|-----|--------------|-------|
| 1 | **Make the first play independent of hover-prefetch; warm the first fragment / first few seconds at a low or mid HLS level.** | Prefetch that arrives too late is worse than none: it competes with the range requests the player needs *now*. | `public/sw.js` (`prefetchHls`, `fetchPrefix`), hover wiring |
| 2 | **Tune hls.js for VOD: cap level to player size, longer forward buffer on good links, `startFragPrefetch`, and let ABR select the start level.** | hls.js defaults are conservative; `maxBufferLength: 30` is a floor, not a target. More tolerance prevents stalls; cap-level and lower prefetch variant protect bandwidth. | `public/player-init.js:427` |
| 3 | **Guarantee fast-start and sensible initial bandwidth:** verify `moov` is at the front for every MP4, offer a 480p/360p rendition for mobile, and keep the highest variant off the first prefetch. | The fastest bytes are the ones the player can decode first; a high-bitrate start over a slow link is the classic rebuffer loop. | derivative/packaging pipeline |
| 4 | **Fix Service Worker scheduling and budgets:** cancel prefetch when the user navigates away or an active video is low on buffer, limit concurrency, prefetch a bounded prefix, and lower the per-file/aggregate cache budget for large media. | The SW currently can warm up to 64 MiB per file and several files at once. With active playback that steals bandwidth; with `Cache Storage` quotas it risks eviction. | `public/sw.js` (`CHUNK_BYTES`, `MAX_CACHED_*`) |
| 5 | **Keep the delivery split and cache key exact:** public HF → 302, private HF → auth proxy/no-store; never shared-cache private redirects; preconnect the *final* CDN host (and use the right credential mode); do not add HF cache rules. | This preserves the working CDN path and avoids security/versioning mistakes while fixing the user-visible latency. | `server.js:1122`, `server.js:1370-1396` |

The rest of this document gives the research basis and the implementation design.

---

## 2. What the current tree already does

| Piece | State (Observed) | What it means |
|---|---|---|
| Delivery route | `GET /files/:name` resolves the object, derives an ETag, sets `Accept-Ranges: bytes`, and either serves bytes or redirects (`server.js:1280-1396`). | One endpoint covers HF, local, and proxy storage; range semantics live at the CDN or proxy. |
| HF public object | Returns `302` with `Cache-Control: public, max-age=...` (300 s cap); no auth header in target (`server.js:1370-1396`). | Browser gets CDN bytes directly. Our 302 is a cacheable hop. |
| HF private bucket | Resolver returns signed headers; `proxyBytes` streams with `private, no-store`. `ttlSeconds` 0 is never stored (`server.js:1339-1340`, `1370-1375`). | Correct: shared caches and proxies must never keep private signed URLs or auth-bearing responses. |
| HLS | fMP4, 4-second fragments, one file addressed by `EXT-X-BYTERANGE`; playlist URIs point at same-origin `/files/...?stream=1&hls=1&q=N` (`src/hls.js:5-11, 24, 48-50`). | The CDN/edge range machinery and our 302 cache work unchanged. No HF signed URL is baked into a playlist. |
| Player | hls.js when `data-hls` exists, with quality selector and progressive fallback; `maxBufferLength: 30`, `backBufferLength: 30`, no level cap (`public/player-init.js:418-473`). | Works, but is not tuned for instant startup or constrained devices. |
| Manifest caching | Master and variant playlists send `Cache-Control: public, max-age=60` (`src/hls.js:125-130`, variant equivalent). | Segment list can be cached for 60s; segment requests reuse the cached redirects. |
| Service Worker | caches synthetic 4 MiB chunks, synthesizes 206 from the contiguous prefix, prefetches via message or hover; cap 64 MiB/file, 40 files (`public/sw.js:1-300`). | Real prefetch layer, but only when an intent signal fires and only within its budget. |
| Edge Worker | 4 MiB aligned chunks in the Cache API, 7-day edge TTL, up to 160 MiB per object; streams chunks lazily to the player (`workers/mew-pocket-edge/index.js:142-165, 393-520`). | Useful head start at the app edge, separate from Cloudflare dashboard Cache Rules. |
| Watch page | `<video preload="auto">`; HF storage gets `preconnect` to `https://huggingface.co` with `crossorigin`, plus `dns-prefetch` for CDN hosts (`server.js:1101-1111, 1122-1124`). | Preload intent is right on the watch page, but the preconnect is not to the host that actually serves media. |

**Reading the gap.** "It buffers and is not prefetching" is consistent with the following chain: the first request waits on a cold resolve → CDN 206; the player may start at a high variant; the 30-second buffer is filled only as fast as the link allows; optional SW prefetch runs sequentially in 4 MiB steps and, for HLS, at the highest level. Adding more caching *somewhere else* does not address the competing requests.

---

## 3. HF delivery: public buckets, private buckets, 302, proxy

### 3.1 What HF gives us

Hugging Face **Storage Buckets** are S3-like mutable object stores; buckets can be public or private, and access can go through the CLI/SDK, S3 API, or HTTP URLs. A public bucket object is addressable at:

```
https://huggingface.co/buckets/<namespace>/<bucket>/resolve/<key>
```

The docs describe bucket access, public/private sharing, and signed URL use. ([Storage Buckets](https://huggingface.co/docs/hub/storage-buckets), [Storage Buckets access](https://huggingface.co/docs/hub/storage-buckets-access)) In our deployment the `resolve` endpoint responds with a `302` to a signed CDN URL on `us.aws.cdn.hf.co`; the CDN serves `206` with `Accept-Ranges: bytes` and `Access-Control-Allow-Origin: *` (Observed). The signed CDN URL carries an `Expires`/`Policy`/`Signature`/`Key-Pair-Id` set, with a TTL of about one hour (Observed; treat as an HF implementation detail, not a contract).

**Practical consequence:** public-bucket HF objects are playable **directly in the browser** — including `<video>` byte-range playback and hls.js byte-range segment loads. We do not need to proxy them for correctness. The app's 302 is what gives the presentation URL a stable, cacheable identity while HF's signed target rotates underneath.

### 3.2 Why HF's own caching headers still make our 302 hop worthwhile

Observed headers:

- `resolve` (302): `Cache-Control: no-store`; CORS allows the site origin, `Vary: Origin`.
- CDN (206): `Cache-Control: no-store`; CORS `*`; `x-hf-cdn-pop` records the PoP.

So **the browser HTTP cache will not retain HF bytes across requests** in this setup. That is not a bug for our design: our own Service Worker owns deliberate reuse by storing whole synthetic chunks in Cache Storage, where `no-store` does not prevent the SW from storing responses it fetches. (The Cache API ignores response caching headers; see [Workbox on serving cached media](https://developer.chrome.com/docs/workbox/serving-cached-audio-and-video).) But it means:

- Do not plan a fix that assumes "the browser will cache the next range because HF sent caching headers." It will not.
- Prefetching must be explicit (Service Worker / disk cache), not inferred from HTTP cache.
- If a future HF change makes the CDN bytes cacheable, our design still works; the browser just gains an extra cache layer.

**The redirect is the opposite case.** HTTP 302 responses are only cacheable when they carry explicit freshness information (or other explicit cache directives); otherwise a browser must re-request them. Our 302 does carry `max-age`, capped at **300 s** (`min(300, redirectTtl)`, `server.js:1387-1396`); the resolver TTL it derives from is itself capped at half the large-file presign lifetime, so 300 s is deliberately far below HF's signed-target lifetime (~1 h). The same header also distinguishes scope: public HF objects get `public`, while presigned/S3 redirects get `private` and therefore stay in the browser, never in a shared cache. ([RFC 9111 §4.2 / §3](https://www.rfc-editor.org/rfc/rfc9111.html)) That is the correct pattern:

- **cold:** request `/files/X` → 302 (cacheable for up to 300 s) → `huggingface.co/resolve` → CDN signed URL → 206;
- **warm (within the redirect's max-age):** each `Range` request goes directly to the cached 302 target; the browser does not re-resolve, does not re-hit our origin, and does not need a new HF signature;
- **after max-age:** a fresh 302 is fetched from our app (edge cache may absorb part of this), with a fresh signature. All of this is safe because the signed target's TTL (~1 h) is comfortably longer than the 300 s redirect cap.

A subtle but important detail: a browser's cache key is the request URI, not the `Range` header. Multiple ranges for the same URL therefore share the cached redirect. That is exactly why the HLS design (one media URL, many `EXT-X-BYTERANGE` requests) benefits: all four-second segments hit the same cached redirect for the same URL. Cloudflare's docs likewise state that Range is not part of the cache key and that range responses can be served from complete or partially cached objects. ([Cloudflare Range requests](https://developers.cloudflare.com/cache/reference/range-requests/))

### 3.3 Redirect vs. proxy: when each is right

| Option | When to use | Pros | Costs / risks |
|---|---|---|---|
| **302 to public HF CDN** (current public path) | Public bucket; normal browser playback; HLS byte ranges | No app bandwidth; CDN scale; cacheable redirect; CORS already allows media. | The origin still performs a resolve per redirect window; CDN doesn't cache our metadata; a per-request redirect (browser) costs a round trip if not cached. |
| **302 to a short-lived presigned URL** | Private bucket; need browser-native seeking/range without giving away long-lived credentials for the whole bucket | No byte proxy; access is scoped by signature and expiry; one signature can serve the player's many ranges. | **Must never be stored by a shared cache**; URLs leak in referers/history/logs if mishandled. Use `private` scope with at most a short max-age (current code: `private, max-age` up to 300 s) and never `public`; do not put them in HLS manifests. |
| **Origin proxy bytes** (current private path) | Private objects where the app must authorize per request; non-HF storage; responses needing custom headers; range fallback when the CDN path fails | Hides storage credentials; full control of headers/auth; can rewrite/transcode. | App's egress is the bottleneck (checked: tunnel/runner latencies dominate); doubles bandwidth cost; must forward `Range`, `If-Range`, and preserve 206; must handle abort/disconnect. |
| **Direct HF `resolve` link in `<video src>`** | Not recommended for our public bucket | Least code. | HF's 302 is `no-store`; every range may re-resolve; no control over signing, analytics, or origin-scoped CORS. **Worse than our current hop.** |

**Recommendation.** Keep the split exactly as it is: redirect for public HF, authenticated proxy for private HF. Never proxy public HF video bytes "just to cache them at Cloudflare" — measured app/tunnel latency is hundreds of milliseconds to well over a second versus tens of milliseconds at a CDN PoP, and it moves egress and CPU onto the origin. The existing code comment in `server.js` already records that reasoning; it matches both the architecture and the measured behavior.

### 3.4 HLS segments and signatures

Because the playlists contain only `/files/<name>?stream=1&hls=1&q=<height>` and byte ranges, **each segment resolves at request time**. No presigned URLs are embedded in playlists, so:

- a manifest can be cached (currently 60 s) without freezing a signed URL;
- a private bucket can be proxied on the segment request without needing signed manifests;
- an expired signature is never a reason for a playlist to fail, only a reason one range request has to re-resolve.

That is the right design for both public and private buckets. If you ever switch to a third-party HLS packager that emits absolute signed URLs, keep the absolute URLs out of the public manifest cache.

---

## 4. Cloudflare specifics for this setup

Cloudflare is only in the path of the **app-facing requests**. Once a public HF object 302s to `huggingface.co`/`us.aws.cdn.hf.co`, the browser's request never traverses our zone. Therefore:

- A Cache Rule for `/files/*` can cache our **302**, or cache bytes only if our Worker/Express is carrying them (the edge Worker's chunk cache, or `proxyBytes` for private/non-HF sources). It cannot make HF's CDN faster or cache HF's bytes.
- `Origin Range Requests` (ORR) tells Cloudflare to fetch cache-aligned ranges from the **origin** on a miss instead of a whole object. With public HF on direct 302, the origin serves no range body; ORR is irrelevant. With our edge Worker or Node proxy carrying bytes, ORR can matter, but the edge Worker's own `caches.default` chunk cache is the first layer — test that path separately rather than assuming a dashboard Cache Rule governs it. ([Cloudflare Range requests](https://developers.cloudflare.com/cache/reference/range-requests/), [Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/))

**What to verify for any cache rule that does exist:**

1. **Query parameters that select bytes must stay in the cache key.** `stream`, `hls`, `q`, `v`, `codec`, `original` select different representations. If the rule uses "Ignore query string," redirects can be reused for the wrong variant or a stale version. The safe default is the full URL. ([Cloudflare cache keys](https://developers.cloudflare.com/cache/how-to/cache-keys/))
2. **Private responses must bypass shared caching.** Private HF byte responses already send `private, no-store`; presigned redirects use `private` plus a short browser-only max-age, and must never become `public` through a rule.
3. **Don't cache 206 as if it were a complete object.** Cloudflare handles partial content itself; let it manage range caching. Use its documented behavior rather than a custom "cache everything" rule with ranged origin fetches. ([Cloudflare cache behavior](https://developers.cloudflare.com/cache/concepts/cache-behavior/))
4. **Do not enable ORR as a cargo-cult fix for this issue.** It changes origin fetch shape only; it does not speed up the browser-to-HF leg. It is worth evaluating only for proxied/Worker media, where a cold 200 MiB origin fetch would otherwise be expensive. Whether ORR is on by default is not fixed in the docs I could verify; check the zone's actual settings.

**Answer to "what Cloudflare cache rule is required":** none for HF delivery. The existing public redirect benefits from being cacheable; that is achieved through our origin `Cache-Control` and must be allowed by cache eligibility. If the zone's current rules don't cache extension-less `/files/*` 302s, the only consequence is another app-origin hit per ~300 s per file — acceptable, and still better than per-range. The browser cache provides the intra-window reuse.

---

## 5. Range requests, 206 caching, and why the browser retries

The mechanics, from the HTTP specs:

- A range request asks for bytes `start-end`; the server answers **206** with `Content-Range` and the requested slice (RFC 9110 §14). Seeking and plain progressive playback both produce ranges; a browser that has buffered ahead can issue `Range` requests that look non-sequential.
- A shared cache may store 206 responses when it understands ranges. Cloudflare docs describe serving range responses from complete or partially cached objects and fetching origin ranges for a miss; range isn't in its cache key. ([Cloudflare Range requests](https://developers.cloudflare.com/cache/reference/range-requests/))
- A **302 without explicit freshness is not reusable**; our `max-age` is what makes the redirect a win rather than an extra round trip. [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html)
- `Cache-Control: no-store` on HF byte responses means the browser's normal HTTP cache must not retain them. Our Cache API stores are unaffected, but our code must not rely on browser-cache reuse. ([MDN `Cache-Control`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Cache-Control) — reference, not a primary spec)

**Consequences for debugging:** a stall may be **not** a cache miss at all:

- the CDN might be serving a high-bitrate range slowly;
- hls.js may have enough metadata but not enough *playable* buffered media for the chosen level;
- the SW may be serving a short 206 from its prefix while the player expects the rest;
- a 302 re-resolve may be slower than the player's buffer underruns;
- the time-to-first-fragment may be longer than the time-to-first-byte because hls.js waits for playlist + init segment.

Measure all of these separately; "hit rate" alone doesn't explain playback smoothness.

---

## 6. The playback pipeline

### 6.1 Progressive MP4: faststart is non-negotiable

For a plain MP4, put the `moov` atom before `mdat` (often called "faststart") and use H.264 High, `yuv420p`, AAC-LC. Without faststart the player must fetch the tail of the file for the index before it can decode anything, which looks exactly like "not prefetching." The app's packaging pipeline already uses `+faststart` for derivatives (see [video-streaming-cache.md](video-streaming-cache.md)); add a cheap verification (`ffprobe`/box scan) for any imported original that is served directly, and refuse to treat a non-faststart MP4 as instantly playable.

### 6.2 HLS with ABR is the structural answer for larger videos

The current fMP4 + byte-range HLS design is sound for VOD:

- 4-second segments balance request overhead against startup and ABR adaptivity;
- `#EXT-X-INDEPENDENT-SEGMENTS` plus regular IDR cadence makes level switching clean;
- byte-range addressing avoids producing many small files;
- the player can switch levels at segment boundaries without restarting.

Rules from the specs and Apple's authoring guidance that matter here:

- A server must not exceed the declared target duration in a way that causes the client to stall; longer-than-target segments delay playback and skew ABR. ([RFC 8216 §6.2.1](https://www.rfc-editor.org/rfc/rfc8216))
- For low-latency viewing, LL-HLS needs partial segments, blocking playlist reloads, and preload hints. It is not something hls.js can conjure from an ordinary VOD playlist. ([Apple HLS authoring spec](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html)) **Judgement:** for this site, low-latency live is not the goal; four-second VOD segments are a reasonable start. Do not take on LL-HLS complexity for a feature that is seeking smooth playback.

**Rendition ladder.** Offer 360p/480p/720p/1080p where the source supports them. The 1080p rendition of a long video is often several Mbps right when the first fragment loads; on mobile or congested links that is the difference between "plays in under a second" and "spins for ten." HLS already exposes the ladder (`src/hls.js:79-91`); the remaining work is tuning the player and prefetcher so they make good choices.

### 6.3 A note on 4-second segments and start latency

The first-fragment delay is the sum of manifest, level selection, init segment, and first media segment. A 4 s segment is fine for VOD, but if the main complaint is "startup feels slow" rather than "rebuffers midway", the first fix is the start level/bandwidth estimate and whether the player can fetch the init + first fragment sooner. Consider a 2 s variant index only if measurements show the first fragment dominating. This is a measured tradeoff, not a spec requirement.

---

## 7. Tuning hls.js for this app

The instance is created at `public/player-init.js:427`:

```js
new Hls({ maxBufferLength: 30, backBufferLength: 30 })
```

hls.js's defaults (verified in the API docs) include `maxBufferLength: 30`, `maxMaxBufferLength: 600`, `startFragPrefetch: false`, `capLevelToPlayerSize: false`, `testBandwidth: true`, `preferManagedMediaSource: true`, and `lowLatencyMode: true`. ([hls.js API docs](https://github.com/video-dev/hls.js/blob/master/docs/API.md))

**Judgement — recommended starting point for VOD** (benchmark before shipping):

| Option | Current | Suggested | Reasoning |
|---|---|---|---|
| `maxBufferLength` | 30 | 45–60 on fast links; leave ~20–30 on slow/metered | More tolerance to throughput dips; with `maxMaxBufferLength` default 600, hls.js can grow the buffer when the link allows. This raises *tolerance*, not throughput; don't expect lower bitrates to disappear if the link can't sustain them. |
| `backBufferLength` | 30 | 30–60 | Supports quick seek-back without refetch; modest memory. |
| `capLevelToPlayerSize` | default false | `true` | Stops a 1080p stream being fetched into a 360px embedded player; saves bandwidth and reduces ABR oscillation. |
| `startFragPrefetch` | default false | `true` | Starts the first fragment earlier, before level selection settles, improving perceived start time. Verify against current hls.js behavior. |
| `testBandwidth` / ABR speed | default | keep defaults initially | Custom ABR can easily make startup worse. Tune only with network-capture evidence; use hls.js's built-in level controls if you need a "start low" policy. |
| Start level | default | Consider `startLevel: 0` only for constrained/mobile connections (level 0 = lowest in a sorted ladder) | Avoids a high-bitrate first fetch; let ABR climb. Measure to ensure it doesn't stall on a slow start. |

**Recommended implementation shape:** create the Hls instance with defaults plus `capLevelToPlayerSize: true` and `startFragPrefetch: true`; set buffer lengths based on a conservative connection hint (`navigator.connection.effectiveType`/`saveData` where available, with a sane default), not guessed per device. Do not force a fixed resolution globally — the user's manual quality menu should still override ABR.

Also make sure `FRAG_LOADED`, `LEVEL_SWITCHED`, `BUFFER_STALLED_ERROR`, and the `waiting` event are observable in development; without these, "it buffers" can't distinguish ABR downgrade from a stalled CDN connection.

**Fallback to progressive.** If HLS fails fatally, the code already destroys hls.js and falls back to a `<source>` (`public/player-init.js:450-463`). That is good; ensure the fallback's quality options also exist and don't silently drop to the highest progressive file on mobile.

---

## 8. Prefetching: what can actually help

### 8.1 What the current Service Worker does

`public/sw.js` (v3):

- caches in synthetic 4 MiB chunks (`CHUNK_BYTES`);
- fetches a contiguous prefix: up to 64 MiB per file (`MAX_CACHED_CHUNKS`), 40 files;
- stores chunks as plain 200 responses and reconstructs a 206 for a range query from the cache;
- starts prefetch on a `mewpocket-prefetch` message from the page;
- for HLS, resolves the master playlist and prefetches the **first (highest)** variant.

This is a reasonable base. The problems are scheduling and priority, not the cache format.

### 8.2 Why more prefetch can make playback worse

- **Bandwidth contention.** Prefetching one file while the user watches another shares the same connection. If the active video has less than a few seconds buffered, prefetch steals from it. A prefetcher must yield while playback is at risk.
- **Wrong variant.** Prefetching the 1080p HLS level into cache for a slow phone uses most of the SW's budget and may never be played at that level. The prefetcher should pick a low or mid level (or let the player tell it), while ABR picks the actual playback level.
- **Not enough to matter for the first view.** A 64 MiB prefix on a 400 MiB file still leaves the first 30 s at CDN speed; only the initial ranges benefit. Prefix-prefetching helps recovers/seeks and repeat views, not the first decode.
- **Quota and eviction.** Cache Storage is per-origin and evictable. Large media caches can be wiped by the browser, and writes can fail with `QuotaExceededError`. Treat cache as a best-effort optimisation (`catch` and continue), as the current code does, and don't hold multi-megabyte ArrayBuffers longer than necessary.
- **Workbox's approach.** For full-file media caching, Workbox's RangeRequestsPlugin caches the whole response and answers `Range` from it; it cannot create a Cache Storage entry from a 206. That matches the mode we use (explicit chunks), but reinforces the point that the SW is a correctness boundary that must synthesize valid 206 responses. ([Chrome Workbox guide](https://developer.chrome.com/docs/workbox/serving-cached-audio-and-video))

### 8.3 Recommended prefetch policy

1. **Priority order:** active playback > watch page first fragment > hovered card > prefetch on interaction only. Never prefetch from an automated on-load list.
2. **Intent signals only:** hover/focus/tap for cards, immediately on watch-page load for the watch-page video (first 2–4 MiB). Cancel on `pointerleave`, `scroll` away, route change, or when a new file is selected.
3. **Respect active playback:** expose the player's current `buffered` ahead-of-currentTime; pause prefetch when it is below a floor (e.g. 10–15 s). Resume when healthy. Use `navigator.connection.saveData` and `effectiveType` to skip prefetch on `2g`/`saveData`.
4. **Choose a low variant for HLS prefetch** (or the last selected level rather than the highest). Do not warm all levels.
5. **Bound concurrency** (one prefetch at a time per browser, or at most one or two) and make it sequential; concurrent 4 MiB fetches are worse than one.
6. **Shorter prefix for immediate benefit:** for a watch-page video, 2–4 MiB (roughly the first several seconds) is often enough to hide the first range CDN latency. Long prefixes are for repeat viewing; don't spend them at the cost of the active stream.
7. **Abort on visibility hide:** `AbortController` in the prefetch already exists for the chunk timeout; tie it also to page visibility and navigation.
8. **Keep chunk synthesis valid:** 206 must include correct `Content-Range`, `Content-Length`, `Accept-Ranges`, and `Content-Type`; avoid a response whose declared length is cut off mid-chunk. Current code's `cachedSlice` already does this; preserve it if refactoring.

**What Service Workers cannot do:** they cannot make the CDN start faster, and they cannot intercept the HF CDN requests directly (they are cross-origin and not controlled by our SW). The SW only sees our origin's `/files` URL before the redirect. This is another reason the delivery layer must stay simple.

---

## 9. Preconnect, DNS, and preload

### 9.1 Preconnect the host that actually answers

The watch page currently emits ([server.js:1122-1124](../server.js#L1122-L1124)):

```html
<link rel="preconnect" href="https://huggingface.co" crossorigin>
<link rel="dns-prefetch" href="//us.aws.cdn.hf.co">
<link rel="dns-prefetch" href="//cas-bridge.xethub.hf.co">
```

Observations and recommendations:

- `huggingface.co` is only the redirect hop. The media bytes come from `us.aws.cdn.hf.co` (Observed). The connection that matters for Range requests is the CDN host. A `dns-prefetch` saves DNS setup but not the TCP/TLS handshake. **Add a `preconnect` for the CDN host when it is known** (it may depend on the bucket's region), keep `dns-prefetch` as fallback for hosts you cannot predict.
- **Credential mode must match.** A `<link rel="preconnect">` defaults to no-CORS; adding `crossorigin` makes it a CORS-mode connection and only preconnect-for-CORS requests can reuse it. The `<video>` element has no `crossorigin` attribute by default, so its media requests are no-CORS; preconnect with `crossorigin` may not be reused. Drop the attribute for the media preconnect unless the element uses CORS. Verify in the Network panel that the preconnect is actually reused (the connection column / "Connection reused"). ([web.dev: preconnect and dns-prefetch](https://web.dev/articles/preconnect-and-dns-prefetch))
- **Limit the set.** Browsers cap preconnects and they can hurt other critical loads; 2–4 origins per page is a reasonable ceiling. For HF, the chain is app origin → `huggingface.co` → CDN; candidates are the two HF hosts. Avoid preconnecting `cas-bridge.xethub.hf.co` unless you have evidence it is used by the playback path.
- Preconnect only on watch pages, where a video is guaranteed; do not put HF preconnects on homepage/grid HTML.

### 9.2 Preload policy

- On the **watch page**, `preload="auto"` plus `preload`-as-early-as-possible is right: this page exists to play that file. The `<video>` is already at `preload="auto"` (`server.js:1105-1111`).
- On **grid/list** pages, use `preload="metadata"` or `none`, lazy mount, and fetch a thumbnail, not the full video. Many autoplaying `preload="auto"` elements can saturate connections and make the clicked video start slower. Check any grid markup against this rule (the current tree uses `preload="metadata"` in the grid, per prior audit).
- Do not add `<link rel="preload" as="video">` for a large HLS stream casually: browser preload scanners may not understand playlists; hls.js already starts the fetch. For a progressive MP4, a `preload` link only helps if it's the LCP and bandwidth is plentiful; otherwise it competes with the player.
- `fetchpriority` on media is not a reliable substitute for the above; don't rely on it.

### 9.3 Range requests and `If-Range`

When the app proxies bytes, forward the `Range` header and any `If-Range`/`If-None-Match`; when it redirects, the browser handles this at the CDN. An ETag is already set by the app for the stable URL (`server.js:1280-1296`), which helps browser caches validate ranges. Ensure fallback/proxy responses don't accidentally strip `Content-Range` or set a full-file `Content-Length` on a 206.

---

## 10. Verification plan

Implement and measure in this order; do not ship tuning without comparing numbers.

1. **Warm vs cold delivery test.** `curl -sS -D - -o /dev/null -H 'Range: bytes=0-1' 'https://<host>/files/<name>?stream=1'` — expect 302 (public HF) and then use `-L` to see 206 from the CDN; verify `Cache-Control` and `Accept-Ranges`. Confirm the redirect is cacheable and that a second range inside its max-age (up to 300 s) doesn't re-resolve. In DevTools, filter to the file request and check: 302 (disk/memory cache), 206 from `us.aws.cdn.hf.co`, timings.
2. **First-frame and stall metrics.** On a cold context and a mid-tier throttled connection, record time to `loadedmetadata`, `canplay`, first `playing`, seconds buffered ahead after 3 s, and stall count. Compare before/after the hls.js option change on the same file and network profile.
3. **Prefetch adversarial test.** Start playback of a large file and simultaneously hover another card; confirm active playback never drops its forward buffer below your floor and that only one prefetch runs. Reload mid-prefetch; verify it aborts and doesn't delay playback.
4. **HLS ladder and start level.** On a phone-sized viewport and a throttled connection, confirm the first variant fetched is not 1080p and that ABR can climb when bandwidth returns. Verify `capLevelToPlayerSize` behaves as expected in a narrow player.
5. **Cache traces.** Check that `/files` 302 cache hit/miss at the edge matches expectations (if a rule exists), that private responses are never cached, and that cache key variants (`q`, `v`, `stream`) don't collide.
6. **Measurement targets (suggested):** on a stable broadband test, first frame under ~2 s and a rebuffer ratio under 1%; at 1.5× the encoded bitrate, no stalls; on throttled mobile, start in the lowest level and recover within two segments.

---

## 11. Consolidated action list

**P0 — do now**

- [ ] Tune hls.js: `capLevelToPlayerSize: true`, `startFragPrefetch: true`, forward buffer 45–60 s on good connections; keep ABR in control of level.
- [ ] Change HLS prefetch to a low/mid variant (or the user's last level), never the highest by default; shorten the first-prefetch prefix.
- [ ] Add `preconnect` for the actual CDN host, remove the mismatched `crossorigin` from media preconnect, keep preconnect limited.
- [ ] Add an explicit "first fragment first" warm-up for HLS on watch page load, at low variant; don't gate it on hover.

**P1 — next**

- [ ] Prefetch scheduler: active-playback-aware, cancellable, single-flight, saveData/2G aware.
- [ ] Confirm the `/files/*` cache-key rule preserves `stream`, `hls`, `q`, `v`, `codec`, `original`; confirm private responses bypass.
- [ ] Version the HLS byte-range URL with the media version (`src/hls.js:49` currently omits `v` while the progressive stream includes it) so long-lived edge redirect/chunk caches cannot survive a file replacement.
- [ ] Verify faststart on every served MP4 and enforce rendition coverage at the low end.

**P2 — measure and consider**

- [ ] Compare 4 s vs 2 s HLS segments for startup; adopt only if TS-first-fragment data supports it.
- [ ] Evaluate Cloudflare ORR for proxied/non-HF media only; not for the HF redirect path.
- [ ] Instrument FRAG_LOADED / LEVEL_SWITCHED / stalls in a dev build; add a lightweight synthetic check to the deploy checklist.

---

## Sources

Official / primary sources used:

- RFC 9111, HTTP Caching — https://www.rfc-editor.org/rfc/rfc9111.html
- RFC 9110, HTTP Semantics (Range requests) — https://www.rfc-editor.org/rfc/rfc9110.html
- RFC 8216, HTTP Live Streaming — https://www.rfc-editor.org/rfc/rfc8216
- Apple, HLS Authoring Specification for Apple Devices — https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html
- Hugging Face, Storage Buckets — https://huggingface.co/docs/hub/storage-buckets
- Hugging Face, Storage Buckets access — https://huggingface.co/docs/hub/storage-buckets-access
- Cloudflare, Range requests — https://developers.cloudflare.com/cache/reference/range-requests/
- Cloudflare, Cache Rules settings — https://developers.cloudflare.com/cache/how-to/cache-rules/settings/
- Cloudflare, Cache keys — https://developers.cloudflare.com/cache/how-to/cache-keys/
- Cloudflare, Cache behavior — https://developers.cloudflare.com/cache/concepts/cache-behavior/
- hls.js API docs — https://github.com/video-dev/hls.js/blob/master/docs/API.md
- Chrome for Developers / Workbox, Serving cached audio and video — https://developer.chrome.com/docs/workbox/serving-cached-audio-and-video
- web.dev, Preconnect and dns-prefetch — https://web.dev/articles/preconnect-and-dns-prefetch

Repository evidence (current tree):

- `server.js:1062-1124` — stream URL building, watch-page `<video>`, HF preconnect.
- `server.js:1280-1396` — file delivery, ETag, range, HF redirect vs private proxy.
- `src/hls.js:1-130` — HLS packaging, 4 s fMP4, byte-range URIs, playlist cache headers.
- `public/player-init.js:418-473` — hls.js configuration and fallback.
- `public/sw.js:1-300` — v3 Service Worker chunk cache and prefetch.
- `workers/mew-pocket-edge/index.js:142-165, 393-520` — edge chunk cache and lazy streaming.
- [docs/video-streaming-cache.md](video-streaming-cache.md) — prior delivery/caching notes; its HLS note may predate the current `src/hls.js` implementation, so treat this document as the current state for HLS.

*Measurements stated as "observed" were taken against the current deployment in December 2026. HF's signed-URL TTL and CDN hostnames are implementation details and may change; the design does not depend on them beyond the 300 s redirect cache cap being shorter than the signed target lifetime.*
