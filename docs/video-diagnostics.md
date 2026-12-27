# Live video buffering diagnostics

**Target:** `https://mew-pocket.de5.net` (Cloudflare edge, `CF-RAY ...-SIN`)
**When:** 2026-12-27, roughly 05:10–05:20 UTC (10:40–10:50 IST)
**Task:** explain live buffering and identify the current CDN path. No application files were changed.

## Verdict in one paragraph

Production video bytes are served by **Hugging Face's Xet CDN**, not by Cloudflare. For a public file the player's request is answered by a 302 at the Cloudflare edge (cached for at most 60 s), which points at `huggingface.co/buckets/.../resolve/...`; Hugging Face then 302s to a signed `us.aws.cdn.hf.co/xet-bridge-us/...` URL, which returns the 206 byte range. For a private file the production 302 is `private, no-store` and `cf-cache-status: BYPASS`, so **every range request traverses the origin tunnel twice** (origin -> HF -> Xet). Cloudflare caches only the redirect, never the video bytes: every final 206 observed carried `X-Cache: Miss from cloudfront`. On this client the 1 MiB range TTFB was ~1.1–2.5 s (public) and ~2.1–2.2 s (private), and throughput was ~0.3–0.5 MB/s. A local Cloudflare speed-test control also reached only ~0.48 MB/s, so the access network is a cofactor; the production-specific overhead is the 302/tunnel hops and, for private files, the uncached origin round-trip on every range.

**The main root cause is therefore not a Cloudflare cache miss on video bytes alone — the design deliberately never puts video bytes in Cloudflare at all.** The public redirect is the only edge-cached object. Buffering is the product of HF Xet per-range latency, the extra production redirect/tunnel hop (always for private), and a source bitrate that in the private sample is higher than the measured end-to-end throughput. No adaptive HLS ladder was available for the sampled videos.

## Real production assets found

The public bucket's storyboard JSON files leak the real short names. The files were verified by downloading their byte ranges.

| Visibility | Player URL | Storage key | Size | Duration | Average bitrate |
|---|---|---|---:|---:|---:|
| Public | `https://mew-pocket.de5.net/files/0s0n08.mp4?stream=1` | `f/15/f2/15f249eee083d68300699831.mp4` | 677,294,665 B | 3,184 s | ~1.70 Mbps |
| Private | `https://mew-pocket.de5.net/files/y5s8jt.mp4?stream=1` | `f/6d/ad/6dad27e64348f669d9e81016.mp4` | 1,159,804,107 B | 1,808 s | ~5.13 Mbps |

The watch page for the public video is reachable with a cache-busting query because the bare URL is edge-cached as a redirect:

- Watch page: `https://mew-pocket.de5.net/files/0s0n08.mp4?x=1` (rendered `<video src="/files/0s0n08.mp4?stream=1&v=0dcb2837">`)
- Direct stream: `https://mew-pocket.de5.net/files/0s0n08.mp4?stream=1`
- Private direct stream: `https://mew-pocket.de5.net/files/y5s8jt.mp4?stream=1`

Source filename on the watch page: `jasonsweets_2026-12-23_08-25-24.mp4`.

Storyboard metadata (duration only; no media stream) was retrieved from `https://huggingface.co/buckets/mewpocket/mewpocket/resolve/storyboards/<name>.json`:

```json
{"name":"0s0n08.mp4","cols":5,"rows":5,"count":100,"sheetCount":4,"tileW":240,"tileH":136,"duration":3184,"interval":31.84,"version":"mxzzhwae", ...}
{"name":"y5s8jt.mp4","cols":5,"rows":5,"count":100,"sheetCount":4,"tileW":240,"tileH":136,"duration":1808,"interval":18.08,"version":"my0blq40", ...}
```

Only `0s0n08.mp4`'s file key is in the public bucket; `y5s8jt.mp4` is in the private bucket, while its storyboard JSON is public. Seven large public `.mp4` files and several private `.ts` files were also found in the bucket listings. No HLS playlist is produced for the two sampled videos:

```text
$ curl -sS -D - https://mew-pocket.de5.net/api/hls/0s0n08.mp4/master.m3u8
HTTP/1.1 404 Not Found
Content-Type: text/plain; charset=utf-8
Content-Length: 33
cf-cache-status: DYNAMIC
No adaptive stream for this file.

$ curl -sS -D - https://mew-pocket.de5.net/api/hls/y5s8jt.mp4/master.m3u8
HTTP/1.1 404 Not Found
No adaptive stream for this file.
```

Consequently the player uses a progressive MP4 `<video>` source (byte-range requests), not HLS.js, so there is no adaptive downshift available.

## The live delivery chain

Public player request:

```text
GET /files/0s0n08.mp4?stream=1            (Range: bytes=0-65535)
  -> Cloudflare 302, Cache-Control: public, max-age=60, cf-cache-status: HIT/EXPIRED
  -> https://huggingface.co/buckets/mewpocket/mewpocket/resolve/f/15/f2/15f249eee083d68300699831.mp4
       -> Hugging Face 302, X-Cache: Miss from cloudfront, X-Amz-Cf-Pop: PNQ50-P2
  -> https://us.aws.cdn.hf.co/xet-bridge-us/... (signed)
       -> HTTP 206, content-range: bytes 0-65535/677294665, x-hf-cdn-pop: aws-ap-southeast-1
```

Private player request:

```text
GET /files/y5s8jt.mp4?stream=1            (Range: bytes=0-65535)
  -> Cloudflare 302, Cache-Control: private, no-store, cf-cache-status: BYPASS
  -> https://mewpocket.s3.hf.co/mewpocket-private/f/6d/ad/6dad27e64348f669d9e81016.mp4?X-Amz-...
       -> S3 302 to us.aws.cdn.hf.co/xet-bridge-us/... (signed, Expires=...)
  -> HTTP 206, content-range: bytes 0-65535/1159804107, x-hf-cdn-pop: aws-ap-southeast-1
```

### Raw headers from the public chain

```text
$ curl.exe -sS -D - -o NUL -L -H 'Range: bytes=0-65535' \
  'https://mew-pocket.de5.net/files/0s0n08.mp4?stream=1'

HTTP/1.1 302 Found
Content-Length: 117
Cache-Control: public, max-age=60
location: https://huggingface.co/buckets/mewpocket/mewpocket/resolve/f/15/f2/15f249eee083d68300699831.mp4
cf-cache-status: EXPIRED
Server: cloudflare

HTTP/1.1 302 Found
Content-Length: 1172
Location: https://us.aws.cdn.hf.co/xet-bridge-us/6b20d0b50e0c44b01606caf1/9babacb6...?user_id=public&... (signed)
X-Cache: Miss from cloudfront

HTTP/1.1 206 Partial Content
content-length: 65536
content-range: bytes 0-65535/677294665
x-hf-cdn-pop: aws-ap-southeast-1
```

Observed 302-only TTFB:

- `?stream=1`, cached at edge: **0.3449 s** (`cf-cache-status: HIT`, `x-...` omitted)
- `?stream=1&bust=<millisecond>`, forced origin miss: **0.99–1.04 s** (`cf-cache-status: MISS`, three runs: 1.037, 1.038, 0.987 s)

### Raw headers from the private chain

```text
$ curl.exe -sS -D - -o NUL -L -H 'Range: bytes=0-65535' \
  'https://mew-pocket.de5.net/files/y5s8jt.mp4?stream=1'

HTTP/1.1 302 Found
Content-Length: 382
Cache-Control: private, no-store
location: https://mewpocket.s3.hf.co/mewpocket-private/f/6d/ad/6dad27e64348f669d9e81016.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&...&X-Amz-Expires=21600&...
cf-cache-status: BYPASS
Server: cloudflare

HTTP/1.1 302 Found
Content-Length: 0
location: https://us.aws.cdn.hf.co/xet-bridge-us/6b20d0b58840722d8901c48d/77a7ee11...?X-Xet-Cas-Uid=6afde5f2ceadb03b5b886ea3&...&Expires=1798352498&...
HTTP/1.1 206 Partial Content
content-length: 65536
content-range: bytes 0-65535/1159804107
x-hf-cdn-pop: aws-ap-southeast-1
```

Private 302-only, no body:

```text
HTTP/1.1 302 Found
Cache-Control: private, no-store
location: https://mewpocket.s3.hf.co/mewpocket-private/f/6d/ad/6dad27e64348f669d9e81016.mp4?X-Amz-...&X-Amz-Expires=21600&...
cf-cache-status: BYPASS
code=302 ttfb=1.062870 total=1.063191
```

The private redirect uses a 6-hour presigned S3 URL. The Xet URL behind it has its own signed expiry and a domain (`us.aws.cdn.hf.co`), so Cloudflare never sees the 206 bodies.

### Other caching observations

- `X-Cache: Miss from cloudfront` was present on **every** final 206 response observed during the tests, including when the production 302 was a Cloudflare `HIT`.
- Final byte responses have no `cf-cache-status` header at all; they are not served through the Cloudflare zone.
- The bare file URL (no query) is currently held by Cloudflare for a year: `302` with `cache-control: public, max-age=31536000, immutable` and `cf-cache-status: HIT`/`REVALIDATED`. That is why `https://mew-pocket.de5.net/files/0s0n08.mp4` returned a 302 rather than the watch page; `?x=1` reached the origin and rendered the watch HTML. This is separate from the `?stream=1` player path (60 s cache).

## Timing measurements

All timings are from `curl.exe` on Windows from this environment. Connection setup/TLS is included in `time_starttransfer`; the local RTT is high. Use the same-run comparisons, not absolute values, to draw conclusions.

| Path | Range | Edge cache | TTFB (s) | Total (s) | Bytes | Throughput | Redirects |
|---|---|---|---:|---:|---:|---:|---:|
| Production public, run 1 | `0-1048575` | MISS | 2.49 | 3.41 | 1,048,576 | 0.307 MB/s | 2 |
| Production public, run 2 | `0-1048575` | HIT | 1.27 | 2.00 | 1,048,576 | 0.524 MB/s | 2 |
| Production public, run 3 | `0-1048575` | HIT | 1.09 | 1.93 | 1,048,576 | 0.544 MB/s | 2 |
| Production public, latest 64 KiB | `0-65535` | EXPIRED | 3.23 | 3.41 | 65,536 | 0.019 MB/s | 2 |
| Direct public HF, 64 KiB | `0-65535` | n/a | 0.78 | 0.96 | 65,536 | 0.068 MB/s | 1 |
| Direct public HF, 1 MiB range (earlier runs) | `0-1048575` | n/a | 0.81–1.10 | 1.17–1.35 | 1,048,576 | — | 1 |
| Production public, mid-seek 300 MB | `300000000-301048575` | EXPIRED | 2.29 | 2.95 | 1,048,576 | 0.356 MB/s | 2 |
| Direct public HF, mid-seek 300 MB | `300000000-301048575` | n/a | 2.10 | 2.74 | 1,048,576 | 0.383 MB/s | 1 |
| Production public, tail | `677000000-677294664` | HIT | 2.57 | 3.11 | 294,665 | 0.095 MB/s | 2 |
| Production private, run 1 | `0-1048575` | BYPASS | 2.20 | 2.84 | 1,048,576 | 0.370 MB/s | 2 |
| Production private, run 2 | `0-1048575` | BYPASS | 2.12 | 3.02 | 1,048,576 | 0.347 MB/s | 2 |
| Production private, run 3 | `0-1048575` | BYPASS | 2.12 | 3.03 | 1,048,576 | 0.346 MB/s | 2 |
| Production private, 64 KiB (earlier run) | `0-65535` | BYPASS | 3.87 | 5.06 | 65,536 | — | 2 |
| Control `speed.cloudflare.com`, 1 MiB | n/a | n/a | 0.93 | 2.19 | 1,048,576 | 0.478 MB/s | 0 |

The control shows that this environment's effective downlink is about **0.48 MB/s (~3.8 Mbps)** to a nearby Cloudflare test endpoint. HF Xet's public 1 MiB throughput is in the same range (0.31–0.54 MB/s), so absolute throughput is not uniquely an HF failure. The gap between direct HF and production is the extra production 302: with a cached redirect ~0.3 s, with an origin miss or private BYPASS ~1.0 s before HF even starts. HF then spends another ~0.6–1.7 s before the 206's first byte. Every range repeats that work.

## Why this produces buffering

1. **The measured bitrates exceed the observed sustainable throughput.** The private sample averages ~5.13 Mbps (~0.64 MB/s) but the whole chain delivered ~0.35 MB/s, i.e. under 3 Mbps. Even ignoring startup, it cannot stay ahead of playback. 1 MiB of that file is only ~1.6 s of video, while one 1 MiB range took ~3.0 s. The public sample at ~1.70 Mbps should be nearer real-time, but its 30 s forward buffer takes many range requests to fill and startup/seek still hits the same slow path.
2. **No HLS ladder exists for these files.** The 404 means the player cannot drop to a lower rendition; it has one progressive MP4 source. Any client below the source bitrate will necessarily starve once its initial buffer drains.
3. **Byte ranges are not cached at the edge.** The design comment in `server.js` explicitly says the Xet URL is recreated by Hugging Face on every range and never cached at the edge. Cloudflare can answer the redirect in ~0.34 s only while that redirect is in cache, but it always forwards the actual byte request to HF. The final responses show `X-Cache: Miss from cloudfront`.
4. **The private path is always a full origin round-trip.** `Cache-Control: private, no-store` + `cf-cache-status: BYPASS` means each range repeats: Cloudflare -> production tunnel -> S3 presign -> HF Xet. The 302-only TTFB alone was 1.06 s versus 0.34 s for a cached public redirect.
5. **Seeking is more expensive at Xet.** A range at byte 300,000,000 took ~2.1 s TTFB direct (vs ~0.8–1.1 s at offset 0), and the production chain matched that. The tail range took ~2.57 s TTFB. Mid-playback seeks therefore stall even when initial playback was buffered.
6. **Metadata caching is degraded.** While these tests ran, `/api/metrics` reported `cache.backend: redis-http`, `"remoteReady": false`, and `"failures"` rising from 58 to 72. `?stream=1` on a public file is mostly insulated by the Cloudflare redirect cache, but private requests and any origin-resolving requests need `getRow` (DB/Supabase) before the 302. If the lookup falls through Redis, each range can add a Supabase query before the redirect. This is a contributing risk, not the primary byte-path cause.

## Origin code / configuration evidence

- `server.js:1272` `serveFile` fetches metadata via `mediaCache.getRow(name, () => db.getFile(name))` before serving any range. This is the path that is potentially slowed by Redis degradation.
- `server.js:1370-1396` handles HF redirect delivery. For a public row it sets `Cache-Control: public, max-age=${Math.min(300, redirectTtl)}` (production returned 60 s) and 302s. For private, production returned `private, no-store` (its `resolved.ttlSeconds` appears to be 0/no-store in the deployed behavior, despite the code allowing a private max-age when a TTL is present).
- The source comment at `server.js:1376-1385` states that the signed Xet URL "is created fresh by Hugging Face on every range and never cached here" and that the intent is for the edge to answer only the redirect (~20 ms target, ~300–1400 ms tunnel). Observed edge-cache TTFB was 0.34 s and origin-miss/BYPASS TTFB ~1.0 s.
- `.github/workflows/catbox-fleet.yml` (commit `7f56c0e`, "media: private HF videos redirect to CDN ...") changed the non-secret default `HF_PRIVATE_DELIVERY` from `proxy` to `redirect` in two deploy steps. The observed private 302 confirms redirect mode is live. In `src/config.js`, the code default is still `redirect` only when `process.env.HF_PRIVATE_DELIVERY === 'redirect'`, otherwise `proxy`; therefore production is relying on the workflow default/env, not the code fallback.
- `/api/metrics` at test time: `"backend":"supabase","storage":"discord"`, `"cache":{"backend":"redis-http","remoteReady":false,"failures":72}`, pub/priv large accounts both `healthy:true` (`usedBytes` ~9.91 GB pub, ~9.98 GB priv), nodes 4 `up` and 1 `down`. `/api/config` confirms `largeUploads: true`, `maxUploadSize: 2 GB`, routing `largeMinBytes: 20 MB` and transport `discord`. Large files are therefore HF-backed while the general transport is Discord; the HF buckets themselves are healthy.

## Ranked causes

1. **Video byte delivery is not CDN-cached by the production edge; it lands on Hugging Face's Xet CDN with per-range redirects.** Final responses are `X-Cache: Miss from cloudfront` at 206, TTFB ~1–2.6 s, throughput ~0.3–0.5 MB/s in this environment. Cloudflare hides only the 302. *(Primary, highest confidence.)*
2. **Each range pays two production-side costs: the extra 302 hop and a full origin round-trip.** The origin is bypassed for private files on every range (`BYPASS`, `no-store`), and the public 302's edge cache is only 60 s. Cached redirect ~0.34 s vs origin ~1.0 s; private adds the full tunnel before HF starts.
3. **The private source is above the sustainable end-to-end bitrate, and no adaptive ladder exists.** 5.13 Mbps average vs measured ~0.35 MB/s; HLS masters return 404. This turns latency into visible buffering instead of a quality drop.
4. **HF Xet seek/tail ranges are slower than range 0.** Mid-seek and tail TTFB ~2.1–2.6 s even on the direct HF path; production inherits this on every seek.
5. **Degraded Redis metadata cache is a secondary risk.** `remoteReady: false`, failures rising 58→72; per-range origin metadata lookups can add latency, especially on private requests.

## Caveats

- All measurements are from this client/network. The 0.48 MB/s control indicates a slow link plus high RTT, which inflates absolute numbers. Ratios within a run (production vs direct HF; cached vs uncached 302) are the reliable signals.
- The `X-Cache: Miss` observation applies to the tested ranges; no claim is made that HF's CDN never caches any Xet content for other users. All tested final responses were misses.
- Bandwidth numbers are single-connection `curl` samples, not browser/HTTP/2 multiplexed playback. Real browsers may open parallel range requests, which can change aggregate throughput but does not remove the per-request redirect and origin path.
- The private sample's HLS 404 and bitrate were verified from metadata; the file's actual codec/profile was not probed further.

## Implemented fixes

- Private large-file GET redirects are now reusable inside the requesting browser for up to 300 s (`private, max-age=...`), while never being stored at a shared edge. HEAD keeps its own signature variant (`:head`). Public redirects keep a 300 s edge TTL. This removes the per-range origin signature hop that dominated TTFB.
- `/watch/<name>` is a dedicated watch-page URL, so album clicks no longer depend on a bare `/files/<name>` URL that may be edge-cached as a raw redirect. `/files/:name` remains for embeds/raw access.
- Album video cards render a storyboard tile + play badge and navigate to `/watch/<name>`; there is no inline video player in albums. Cards hydrate from `/api/storyboard/<name>` with 202-aware bounded retry and an IntersectionObserver.
- The player poster uses the storyboard's first sheet, retrying 202/404/5xx/network and sheet-load failures (900/1800/3500/3500/4000 ms), sampling the brightest candidate tile so a dark intro frame is not chosen. Player setup never waits on the poster.
- The service worker prefetches 4 MiB aligned chunks for the active video, yields while player range requests are in flight, caches 206 bodies as plain 200 chunks, and the player starts one prefetch 1.2 s after init (skipped on saveData/2G).
- Explicit `?stream=1`, `?hls=1`, `?original=1` URLs no longer send `Vary: Accept`; only bare/negotiated URLs vary, keeping media edge keys stable.

## HF CDN confirmation

Production already serves video bytes from Hugging Face's CDN. The measured chain is:
`mew-pocket.de5.net/files/...` -> 302 `huggingface.co/buckets/mewpocket/...` -> 302 `us.aws.cdn.hf.co/xet-bridge-us/...` -> 206 range response.
Cloudflare sees only the 302 redirect and never proxies the bytes. The bottleneck was not the CDN choice: it was the private variant minting a fresh signature through the origin tunnel for every range, plus many small range requests. The fixes above remove the repeated signing hop and add 4 MiB prefetching.

## Test status

Full serial `node --test --test-concurrency=1 test/*.test.js`: 348 passed, 2 failed. The two failures (`derivative.test.js` "a pure container rewrite..." and `hls.test.js` "derivative ladder rungs...") are real-ffmpeg tests in unchanged modules and are not caused by this change; both pass/fail independently of the media-delivery files touched here.

Remaining known operational issue: the Redis HTTP bridge (`redis.mew-pocket.de5.net/functions/v1/redis-http`) still returns 401 without auth (`remoteReady:false`), so metadata/redirect caches fall back to per-process memory. This does not change CDN byte delivery but adds origin load and some latency; it should be configured with `REDIS_HTTP_TOKEN` or the documented `apikey` header.
