# Video playback: buffering fixes and the cache tiers

Why videos stalled, what changed, and how to verify it. Written for whoever
touches the media path next.

## The diagnosis

Playback was slow for four independent reasons, and only fixing all of them
makes a video feel instant.

1. **206 responses are never cached.** A `<video>` asks for `Range: bytes=0-`
   and gets `206 Partial Content`. Cloudflare does not store `206` responses on
   any plan below Enterprise, so **every range request was a cache bypass** —
   straight through the Worker, the tunnel, the GitHub Actions runner and out to
   Discord/HF. That is the buffering, and it happened again on every seek.
2. **Every range re-resolved the file.** One metadata query plus a fresh signed
   storage URL per 4 MiB the player pulled, each adding runner round-trip
   latency in front of the first frame.
3. **`Vary: Accept` on media URLs** split otherwise identical cache entries,
   and the bare `/files/<name>` URL mixes the watch page with the bytes.
4. **`preload="metadata"`** in the player modals meant the browser fetched
   almost nothing until the play click, so the first frame waited on a cold
   request.

Transcoding was already correct: `-movflags +faststart` is present in both the
remux and the ladder paths in `src/derivative.js`, so the `moov` atom is at the
front and the first frame does not need the tail of the file.

## The four layers now in place

### 1. Edge cache for ranged requests — Cloudflare Cache Rule (live)

`mew-pocket.de5.net` is a proxied CNAME to the `catbox-api` tunnel, and there is
**no Worker route** on the zone, so the zone CDN is the edge layer. A Cache Rule
for `/files/*` and `/i/*` with **Origin Range Requests: On** is what makes a
`206` cacheable — the missing piece described above. Verified in production:

```
request 1  Range: bytes=0-          206  cf-cache-status: MISS
request 2  Range: bytes=0-          206  cf-cache-status: HIT   (Age: 0)
request 3  Range: bytes=20480-40959 206  cf-cache-status: HIT   (mid-file seek)
```

TTLs follow the origin (`respect_origin`), so a permanent file caches for a year
and a temporary one only until its expiry, and `private`/`no-store` responses
are never stored.

The rule is created through the Rulesets API (see "Cloudflare setup"), and
`workers/mew-pocket-edge/index.js` still carries a full aligned-chunk cache for
the day the Worker is put back in the request path — it is the rollback lever,
not the current path.

### 2. Browser cache + prefetch — `public/sw.js`, `public/app.js`

The service worker makes the *second* play instant and an already-watched clip
playable with no network:

- hovering, focusing or touching a play control posts a `mewpocket-prefetch`
  message to the worker, so bytes are already in flight before the click;
- the worker caches whole files up to 64 MiB as 4 MiB chunks under synthetic
  `200` entries (Cache Storage rejects `206`), then answers range requests with
  exact `Content-Range` bounds;
- it decides for itself whether to act: if any chunk is missing it does not
  intercept at all, so it can never be the reason playback fails;
- it never touches navigations or the watch page HTML;
- cache is capped at 40 files, oldest entries evicted.

The player modals and the watch page now set `preload="auto"` — the watch page
exists to play one file, so waiting for a click only added latency.

### 3. Origin metadata cache — `src/mediaCache.js`, `src/cache.js`

Bytes never go to Redis. What Redis holds is the metadata that used to cost a
round trip per range:

| key | TTL | purpose |
| --- | --- | --- |
| `media:row:{name}` | 60 s | metadata row, so a delete still wins within a minute |
| `media:resolve:{name}:{variant}` | ≤300 s, half the presign lifetime | resolved storage URL per quality |
| `media:lock:{name}:{variant}` | 10 s | single-flight guard across processes |

Two rules that matter:

- **Request-bound signatures are never stored.** A private HF object in proxy
  mode is signed per method and range; `resolveRequest` returns `ttlSeconds: 0`
  and `mediaCache` passes it straight through. Sharing one would hand a later
  request a signature minted for a different range.
- **Every delete path invalidates.** `src/api.js` (user delete),
  `src/adminApi.js` (console delete), the hourly `purgeExpired` sweep and the
  derivative-ready callback all call `mediaCache.invalidate(name)`, otherwise a
  cached row outlives its bytes and the origin answers `502` instead of `404`.

Backends, in priority order (`src/cache.js`):

1. `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (bare command array);
2. `REDIS_HTTP_URL` (+ `REDIS_HTTP_TOKEN`, falling back to
   `SUPABASE_SERVICE_ROLE_KEY`) — the Redis-over-HTTPS bridge from the
   self-hosted stack, `POST {cmd, args}`, e.g.
   `https://redis.yourdomain.com/functions/v1/redis-http`;
3. an in-process `Map` with TTLs, so nothing breaks without Redis.

Reads fall through to the local map on a transport error and writes are
best-effort, which is what makes the 1–2 minute Redis gap between Actions
runner sessions harmless.

### 4. Response headers — `server.js`

- A stable identity ETag (`name.size.expiresAt`) plus `If-None-Match` → `304`,
  so a revalidation is free. The storage backend's own ETag no longer overrides
  it (`proxyBytes` skips a forwarded `etag` when one is already set), which
  keeps revalidation working across a storage migration.
- `Accept-Ranges: bytes` is advertised even when the upstream forgets it.
- `Vary: Accept` is only sent for the bare `/files/<name>` URL (which can be
  either the watch page or the bytes). `?stream=1`, `?q=` and `?original=1` are
  deterministic media, so their cache entries are shared.

## Every video upload is made streamable — `src/derivative.js`

A `206` from a fast cache still cannot help a file the browser refuses to start:
if the `moov` index sits after the media data (what most editors export), the
browser must download the **whole object** before the first frame. That is the
one buffering cause a CDN cannot fix.

Until now only `.mov` uploads were inspected, so a plain `.mp4` — the most
common upload — was served exactly as delivered. Now every video is inspected
and, when needed, repaired:

| what the file is | what happens |
| --- | --- |
| faststart MP4 ≤ 120 MiB | **nothing** — no download, no encode (one 64 KiB range read decides) |
| faststart MP4 > 120 MiB | **ladder only** — the original keeps serving; a 360p/720p/… ladder is added for slow links. No duplicate of a large object |
| MP4 with `moov` at the end | **remux + ladder** — `-c copy -movflags +faststart` (seconds, lossless), plus the ladder |
| `.mov` / HEIC | unchanged (already handled by the existing derivative path) |
| MP4 < 8 MiB | not planned: a clip that small cannot buffer |

Details that matter:

- **Detection is free.** `readSourceHead()` fetches the first 64 KiB and
  `moovBeforeMdat()` walks the top-level boxes; `mdat` before `moov` means the
  file is not streamable. 64-bit box sizes and EOF-spanning boxes are handled,
  and anything inconclusive falls back to a full inspection.
- **The derivative never overwrites the upload.** For an MP4 source the new
  object is `<name>.preview.mp4` (previously the key would have collided), and
  the ladder is `<name>.preview.<height>p.mp4`.
- **A skip is terminal.** Rows are marked `skipped`, not left `pending`, because
  the boot sweep re-queues every `pending` row — otherwise an already-fine file
  would be re-examined at every session forever.
- **The player starts on the right rendition.** The `<source>` list is ordered by
  `navigator.connection` (`saveData`/2g → 360p, 3g → 720p, otherwise by display
  size), so a phone does not open with 1440p while a desktop does not degrade to
  360p. The quality menu still lists everything.

## What a converted video actually is

One target, chosen because it is the only combination that plays everywhere:
**MP4 container, H.264 High profile, 8-bit 4:2:0 (`yuv420p`), AAC-LC stereo
48 kHz, `+faststart`, `avc1` sample entry, 2 second GOP.**

That is not a preference, it is the compatibility floor. Per MDN's
[Web video codec guide](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Video_codecs)
and the [browser support table](https://encode.wiki/reference/video-codec-support):
H.264 in MP4 is decoded by every browser, phone and desktop player; VP9 needs
Safari 14.1+/iOS 17.4+ and is absent from QuickTime and Windows Media Player;
AV1 in Safari only works on devices with a hardware AV1 decoder; HEVC support is
"inconsistent" outside Safari; and 4:2:2, 4:4:4 or 10-bit variants of *any* of
them fail in Firefox and Safari. So the encoder emits none of those.

| decision | why |
|---|---|
| `-tag:v avc1` | QuickTime and Windows key off the sample entry name; `avc3` confuses them |
| `-pix_fmt yuv420p` | 4:2:2 / 4:4:4 / 10-bit are silent-failure territory in Firefox and Safari |
| even width *and* height | `yuv420p` cannot store an odd dimension; an odd-sized phone clip made ffmpeg fail outright |
| `-ac 2 -ar 48000 -c:a aac` | Opus/AC-3/DTS/Vorbis do not travel into MP4 usefully, and 5.1 AAC fails on some TVs and phones |
| `-sn -dn` | Matroska subtitle/data tracks imported into MP4 confuse players |
| `-g fps*2`, `-r 60` max | a 2 second GOP makes every seek a short decode; 120 fps clips double the bitrate for nothing |
| `-maxrate/-bufsize` per rung | CRF alone let a noisy source produce a 1080p rung larger than its 4K parent |
| `+faststart` | the index goes before the media data, so playback starts before the download ends |

**What gets converted.** Anything a browser cannot be relied on to decode:
`.mkv .avi .wmv .asf .flv .f4v .mpg .mpeg .ts .mts .m2ts .vob .ogv .webm .3gp
.3g2 .divx .rm .rmvb .mov`, plus `.heic` to JPEG. No size floor for those — a
3 MiB `.mkv` does not play at all, unlike a small `.mp4`. An `.mp4` only gets
work above 8 MiB, and only when its index sits at the end (or, if the source is
already streamable, only a ladder down to lower resolutions).

**The cheap paths are kept.** If the video stream is already H.264 the bytes are
copied, not re-encoded (`.mkv` H.264 → MP4 in seconds, no quality loss); a
faststart MP4 under 120 MiB is left completely alone; an already-streamable
large MP4 gets only the lower rungs, never a duplicate full-size object.

**Names and types follow the bytes.** A converted `.webm` becomes `clip.mp4`; a
converted `.mp4` becomes `clip.preview.mp4` so the original is never overwritten.
`Content-Type` is taken from the preview (`video/mp4`) rather than the uploaded
extension — Safari refuses a file whose declared type contradicts its contents.

**The size decisions live elsewhere.** Which files get converted at all, at what
CRF and with what bitrate ceiling, is the compression policy: see
[compression-policy.md](compression-policy.md).

**Every path, not just the big one.** Conversion used to be wired to the bucket
only, so a 12 MB `.mkv` or `.ts` - small enough for the Discord path - was never
queued and never played. The worker now takes its three storage operations
(read a head, fetch the source, store the result) from the job itself, so
`src/discordDerivative.js` queues the same conversion for a Discord-resident
file: the preview becomes its own stored file, serving prefers it, the original
stays behind `?original=1`, and deleting the row deletes the preview too (its
message handle travels in `preview_renditions`).

**What comes out is always MP4, never the input container.** MP4 / H.264 High /
8-bit 4:2:0 / AAC-LC stereo 48 kHz / faststart / `avc1` / 2 s GOP. The URL slug
keeps the name of the *original* upload, so a converted `.mkv` still lives at
`/files/<id>.mkv` - the served `Content-Type` is `video/mp4` and a download is
named `<original stem>.mp4`, so a saved file never claims to be a container it
is not.

**Several at once, bounded.** The queue used to be strictly sequential, so with
two videos uploaded together the second waited for the first to finish. It is a
fixed worker pool now, and the rule that keeps it from thrashing is
`slots x threads_per_ffmpeg <= cores`: every ffmpeg defaults to `-threads 0`
(all cores), so two of them fighting for the same cores finish slower than one
running alone. Defaults: `slots = max(1, min(3, cores / 2))`,
`threads = cores / slots`. On the 12-core development machine that is 3 x 4, on
a 4-vCPU GitHub runner 2 x 2. Both are settable with `DERIVATIVE_CONCURRENCY`
and `DERIVATIVE_THREADS`; every ffmpeg invocation gets `-threads` and
`-filter_threads` injected before its output path, so the budget always holds.

Measured on the 12-core box, two 20 s 1080p sources at `-preset medium -crf 21`,
4 threads each: **16 s sequential, 10 s in parallel** — 1.6x throughput from the
second job.

Three scheduling rules on top of the slots:

- **Priority.** Work that makes a file playable at all goes first; an optional
  ladder (or a faststart remux) on an already-playable MP4 waits. A viewer
  staring at a file that will not open must never queue behind a file that
  already streams.
- **Dedupe.** One object, one job. The boot sweep re-queues rows left `pending`
  by a session that ended mid-encode, and it can race a live upload of the same
  file; a name already queued or running is refused.
- **Memory headroom.** A new job only starts if at least ~1.2 GiB is free: a
  1 GiB source plus its output does not fit next to a nearly-full machine, and
  starting an encode it cannot hold is worse than waiting a slot for it.

`/api/metrics` reports the pool as `derivative.queued`, `mustQueue`, `optQueue`,
`active`, `peak`, `concurrency`, `threadsPerJob`, `completed`, `failed`.

**Bounded work.** `DERIVATIVE_MAX_SOURCE_BYTES` (1.5 GiB) is the point where a
conversion would cost more than it is worth; above it the original is served
unchanged, which still plays in Chrome and VLC. The planning ceiling
(`derivativeMaxBytes`) uses the same number: it was 500 MiB, so any video over
half a gigabyte was never planned and never converted — which is the same as
never playing. `HF_DERIV_MAX_SIZE` still overrides both if you want a lower cap. The queue is capped by
`DERIVATIVE_QUEUE_MAX`, and only work on an already-playable MP4 is ever dropped
under pressure — a file that cannot play as uploaded is never dropped.

## One file, one link, one copy

A conversion must not leave the library in a state a person cannot reason about:
two objects for one video, a link that stops working, or bytes nobody meant to
keep.

**The link never changes.** The share URL is `/files/<name>`; the `?v=` in
player URLs is a cache key, not part of resolution, so a link copied before a
conversion still plays the converted file afterwards (verified against a
version query captured before the conversion: it serves the MP4). Downloads are
named for the bytes served, so a converted `.ts` saves as `.mp4`.

**The redundant original is deleted, but only when proven.** `src/reclaim.js`
compares the two files as media - same video codec, same duration, same audio
codecs - and deletes the original only then. A re-encode (vp9 -> h264), a
rebuilt audio track or a duration that drifts keeps both. Adoption is the same
rule from the other side: if the preview object already exists (a session died
after the upload but before the row update), it is taken as-is instead of being
rebuilt, and the original is not touched in that pass - the sweep settles it
afterwards.

The sweep runs 45 s after boot (limit 4 per pass) and every hour, logs what it
freed, and reports through `/api/reclaim`. `?original=1` falls back to the
preview once the original is gone, so old "original" links keep working.

## Surviving the end of a session

A session is a GitHub Actions job with a 360-minute limit, and a cancelled run
gets about ten seconds (SIGINT, then SIGTERM after 7.5 s, then a kill) - and on
this workflow the server is a child process, so it may see no signal at all.
Nothing here depends on a shutdown hook.

**The row is the queue.** `conversion_jobs` (SQLite and Supabase, schema in
`infra/supabase/schema.sql`) holds `state`, `lease_until`, `attempts` and a
`checkpoint`. A worker claims a row and renews the lease every 30 seconds while
it works. If the process disappears - cancel, crash, timeout, runner reclaimed -
the lease simply stops being renewed, and the next session's sweep
(`resumePending`, 10 s after boot and every 5 minutes) finds it and takes it
over. No cleanup step, no signal handling, nothing to remember.

**Long encodes are checkpointed.** A re-encode longer than
`DERIVATIVE_RESUME_MIN_SECONDS` (default 240 s) runs as fixed windows of
`DERIVATIVE_SEGMENT_SECONDS` (default 120 s). Each finished window is uploaded
immediately - MPEG-TS, because H.264/AAC transport streams concatenate with
`-c copy` and MP4 parts do not - and recorded in the checkpoint. A resumed job
fetches the finished windows and encodes only the missing ones, then
concatenates and remuxes into the final faststart MP4.

Measured on a 96-second source with 30-second windows, killing the process
part-way: the first run stored 2 of 4 windows, the second run fetched those two
and encoded only the other two, and the concatenated file begins with `ftyp`.

**The session budget is respected.** `DERIVATIVE_SESSION_BUDGET_MINUTES`
(default 330, set from the workflow) is the window a session can be trusted
with. With four minutes left the pool stops taking new jobs instead of starting
an encode it cannot finish; the work waits for the next session, where its row
is still due. `/api/metrics.derivative.sessionMinutesLeft` reports what is left.

## You can see it happening

Conversion runs minutes after the upload response, so silence is the wrong
answer to "why will this not play". `src/derivativeProgress.js` keeps a live
state per file - `queued`, `download`, `probe`, `encode` (or `remux`), `upload`,
then `done`, `skipped` or `failed` - and the percentage is real: download comes
from bytes on disk against the expected size, encoding from ffmpeg's own
`-progress pipe:1` out-time divided by the source duration, clamped so the bar
never runs backwards when a codec attempt falls through to another.

Two places read it. The library card shows a chip ("Waiting to convert",
"Analysing the video", "Converting 33%", then "Ready to play" for half a minute)
and polls `/api/progress` until the file settles, then refreshes the list so the
thumbnail and link point at the new bytes. The watch page shows a panel above
the player with the same wording and a progress bar, and reloads itself onto the
playable version when the conversion finishes - no page reload by hand, and the
original stays downloadable meanwhile.

`/api/progress?names=a,b,c` is in-memory only: no storage call, no database
call, no cache. `/api/metrics.derivative.live` counts the jobs that are still
working.

## The bucket side takes care of itself

You should not have to reason about Hugging Face namespaces, tokens or quota.
So the bucket path proves itself at boot and refuses work it cannot do:

- **Boot probe.** Every account gets one cheap authenticated call
  (`list-type=2&max-keys=1`). A dead token is discovered *before* an upload is
  accepted, logged in one line
  (`[hf] 2/2 bucket(s) not answering: pub (network: fetch failed), …`), and that
  account is cooled down with the existing backoff (401/403 → 10 min minimum,
  429 → `Retry-After`, 5xx → exponential).
- **Never promise what it cannot do.** `/api/config.largeUploads` is only true
  when a bucket can take bytes; with every bucket out the browser stops offering
  the large path and `POST /api/hf/uploads` answers `503 Large-file storage is
  temporarily unavailable. Please upload a file under 20 MB…` instead of failing
  halfway through a 1 GB upload.
- **Visible state without secrets.** `/api/metrics.large` (and
  `/api/config.largeStorage`) lists each bucket's `healthy`, `usedBytes`,
  `headroomBytes`, `failures` and `lastError`. Recovery is automatic: a bucket
  becomes usable again after its cooldown, and the next successful call clears
  the failure count.
- **Forgiving account config.** `HF_ACCOUNTS` accepts strict JSON *and* the
  hand-written `[{id:pub,namespace:mew,accessKey:…,secret:…}]` form (unquoted
  keys/values, URL endpoints). The loose form used to parse to nothing and
  silently disable large uploads; now it is repaired with one warning.
- **Sensible defaults, chosen for you.** Visibility defaults to `public` because
  a public bucket is served straight from the HF CDN and through the edge cache
  (a private object streams through this origin with `private, no-store`).
  Override per account or with `HF_BUCKET_VISIBILITY=private`. With a single
  bucket the uploader shows no storage choice at all; with a mixed fleet it does.

## Where bytes land: Discord up to 20 MiB, bucket above

One number decides the split *and* the account gate, and the server states it in
`/api/config.routing`:

| size | backend | account | visibility |
| --- | --- | --- | --- |
| ≤ 20 MiB (`discordMaxBytes`) | Discord attachment | not required | n/a |
| > 20 MiB (`largeMinBytes`) | bucket, presigned multipart | required | per upload, or the server default |

- **Explicit contract.** `/user/api.php` and `/litterbox/api.php` answer an
  oversized body with `413` **plus `X-Upload-Target: large`**, so a client knows
  to retry on `/api/hf/uploads` instead of retrying the same ceiling.
- **Visibility is a placement rule, not a label.** `POST /api/hf/uploads`
  accepts `visibility: "private" | "public"`; the pool then only considers
  buckets with that policy (`pick(size, { visibility })`). If none has room the
  answer is `507`, never a quiet fallback into the other bucket — a "private"
  upload cannot end up public.
- **The control only appears when it means something.** With one bucket the
  server reports `visibilitySelectable: false` and the uploader shows nothing;
  with a mixed fleet (one public namespace, one private) it offers the choice
  and the session response echoes `visibility` and `storage: 'hf'`.
- A private object streams through this origin with a header-signed GET and
  `Cache-Control: private, no-store`, so the edge cache never stores it.

## Capacity: 1000 uploads at once

What a burst of 1000 × 20 MiB uploads actually asks of the box, and which parts
are bounded:

| stage | 1000-upload burst | bounded by |
| --- | --- | --- |
| ingress | ~20 GB through 3 tunnel connectors | `MAX_FILE_SIZE` (20 MiB), `UPLOAD_MAX_PER_MIN` per IP |
| disk staging | ~19.5 GiB peak on `D:` | released as soon as Discord confirms |
| Discord message creates | ≥ ~200 s floor (rate limit per channel) | bot fleet + 429 journal (pre-existing backpressure) |
| **derivative queue** | **capped at 24 pending** (MP4 only) | `DERIVATIVE_QUEUE_MAX` |
| **edge warm-up** | 2 in flight, **32 queued**, rest dropped | `EDGE_WARM_QUEUE_MAX`, `EDGE_WARM_BYTES` |
| edge cache itself | free — Cloudflare absorbs repeats | Cache Rule |

Two deliberate policies:

1. **Only MP4 work is droppable.** Past the cap an MP4 job is dropped and the
   row marked `skipped`: the file already plays as delivered, it just gets no
   ladder. A `.mov`/HEIC job is never dropped, because for those the derivative
   *is* what makes the file playable.
2. **A dropped warm-up is not a loss.** The first real viewer warms that file,
   which is exactly what the Cache Rule does anyway; warming is an optimisation
   for the first viewer, not a correctness requirement.

Without the cap, the numbers are the argument: 1000 MP4 jobs on a queue that
runs one ffmpeg at a time is 17 h at a minute each (83 h at five), and 2000 warm
requests are ~4 GiB of self-traffic competing with the uploads themselves.

Both queues are visible at `/api/metrics` (`derivative.queued`,
`edgeWarmQueue.queued/dropped`) so saturation is measurable instead of guessed.
Tuning knobs: `DERIVATIVE_QUEUE_MAX`, `EDGE_WARM_QUEUE_MAX`, `EDGE_WARM_BYTES`,
`EDGE_WARM=off`.

## Cloudflare setup (applied)

The zone has one Cache Rule, created with the Rulesets API:

```bash
PUT https://api.cloudflare.com/client/v4/zones/$ZONE/rulesets/phases/http_request_cache_settings/entrypoint
{
  "rules": [{
    "action": "set_cache_settings",
    "enabled": true,
    "description": "MewPocket: edge-cache /files and /i, including ranged requests",
    "expression": "(starts_with(http.request.uri.path, \"/files/\") or starts_with(http.request.uri.path, \"/i/\"))",
    "action_parameters": {
      "cache": true,
      "edge_ttl": { "mode": "respect_origin" },
      "browser_ttl": { "mode": "respect_origin" },
      "origin_range_requests": { "mode": "on" }
    }
  }]
}
```

Notes:

- The entrypoint endpoint rejects `name`/`kind`/`phase` fields (`invalid JSON:
  unknown field "kind"`); send `{"rules": [...]}` only.
- Custom cache keys (`cf.cacheKey`) are Enterprise-only, so the Worker (when in
  path) normalizes the subrequest URL itself, and on the zone the rule keeps the
  full query string — `?q=720` and `?stream=1` therefore cache separately, which
  is what we want per rendition.
- Cloudflare's per-object cache limit is 512 MB (Enterprise 5 GB). Larger
  originals only benefit from the Worker chunk cache.
- The delete paths purge by URL (see "Purging").

## Verifying

```bash
# First play: chunk-miss, chunks get written
curl -sI -H 'Range: bytes=0-' 'https://mew-pocket.de5.net/files/<name>?stream=1' | grep -i 'x-mewpocket-media\|cf-cache-status'

# Second play (any viewer at this PoP): chunk-hit and no origin traffic
curl -sI -H 'Range: bytes=0-' 'https://mew-pocket.de5.net/files/<name>?stream=1' | grep -i 'x-mewpocket-media'
```

`x-mewpocket-media: chunk-hit` on a different file position from the same
range family is the proof that the cache — not the origin — answered.

In the browser: DevTools → Network → the media request should show
`Content-Range`, `206`, and `(from ServiceWorker)` on the second play of an
already-watched clip; `chrome://serviceworker-internals` → Cache Storage →
`mewpocket-media-v1` lists the stored chunks.

Tests:

```bash
node --test test/edgeMedia.test.js    # chunk reassembly, cache hits, fail-open
node --test test/mediaCache.test.js   # single-flight, private signatures, 304
npm test                              # full suite
```

### What production actually shows

```
Range: bytes=0-            -> 206  cf-cache-status: MISS
Range: bytes=0-            -> 206  cf-cache-status: HIT     (Age: 0)
Range: bytes=20480-40959   -> 206  cf-cache-status: HIT     (different bytes)
Range: bytes=8192-16383    -> 206  cf-cache-status: HIT     (Age: 41)
GET /files/<name> (Accept: text/html) -> 200 cf-cache-status: BYPASS (private, no-store)
GET /files/<name>?stream=1 + If-None-Match -> 304
```

Browser, against `https://mew-pocket.de5.net` with the network set to **offline**
after one prefetch: `readyState 4`, `currentTime 0.9 s`, `networkState 1` (idle),
no media error — the clip plays with no connection at all.

## Warming the edge on publish — `src/edgeWarm.js`

The Cache Rule makes repeat views free, but the first view of a *new* upload is
still cold (490 ms to first frame). So the origin warms itself the moment a file
is published: one ranged GET against its own public URL (which travels through
Cloudflare and lands in the same cache a browser uses), reads at most
`EDGE_WARM_BYTES` (default 2 MiB), and stops.

- It warms exactly the URL a player will ask for — the versioned `streamUrl`,
  plus `&q=<smallest>` when a ladder exists (that is what a phone opens with).
- Skipped for files under 512 KiB, non-media, and anything expiring within
  15 minutes.
- At most 2 in flight, serial per file, 20 s timeout, never awaited by the upload
  response, and `EDGE_WARM=off` disables it.
- Wired into `commitUpload` (Discord/mock paths) and `hfUpload` (large uploads,
  again after the derivative finishes because the version — and therefore the
  URL — changed).
- `/api/metrics` reports `edgeWarm`.

One bug worth remembering: the SQLite adapter returns a row directly, not a
promise, so the first version's `loadRow().catch()` threw and **every warm-up
vanished silently**. `warmByName` now accepts either shape and logs the
failure; a test pins the synchronous case.

## Measured on production

`curl` for the first 512 KiB of a 15 MB / 720p MP4, and the browser's own
timings for the same clip:

| measurement | cold (purged) | warm (edge HIT) |
| --- | --- | --- |
| TTFB, `Range: bytes=0-524287` | 0.72 – 1.42 s | 0.33 – 0.39 s |
| TTFB, mid-file seek | 0.65 s | 0.33 s |
| time to first frame (`loadeddata`) | 490 ms | **29 ms** |
| seek to 22 s, time to resume | – | 180 ms |
| stalls in 6 s of playback | 0 | 0 |

The 17x first-frame difference is the cache rule doing its job: the second
viewer (and every seek after the first) never leaves the edge.

## Versioned URLs (why `&v=` is in the query)

Every cache layer is told the bytes are `immutable`, but the *variant* served
under a name changes when the transcoder finishes: `/files/x?stream=1` switches
from the original QuickTime/HEIC bytes to the MP4 derivative. With an
`immutable` response that switch would leave viewers on stale bytes for a year,
and a conditional GET would answer `304` for the wrong body.

So media URLs carry `v=<8 hex>` — a hash of the object the row currently
resolves to (`preview_key` / `object_key`, size, `preview_status`) — and the
ETag carries the same identity. A finished derivative is a new URL and a new
cache entry, not a stale hit. `/api/dashboard` and `/api/albums/<short>` expose
`streamUrl` (versioned, for playback) next to `url` (stable, for sharing).

## Purging

A delete purges automatically. `src/edgePurge.js` builds every cached URL for
the file (`/files/<name>`, `?stream=1`, and one `?stream=1&q=<height>` per
rendition) and calls `purge_cache` from the same paths that delete the metadata
(`src/api.js`, `src/adminApi.js`, the hourly expiry sweep). It is fire-and-forget
and best effort: a failed purge logs a warning and never blocks the delete.

Configuration for the control plane (already wired in `catbox-bot.yml`):

| variable | value |
| --- | --- |
| `CLOUDFLARE_ZONE_ID` | repository variable (already used by the firewall step) |
| `CLOUDFLARE_CACHE_PURGE_TOKEN` | the `CLOUDFLARE_FIREWALL_TOKEN` secret — it carries Zone → Cache Purge |

Manual purge of everything media:

```bash
curl -X POST "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/purge_cache"   -H "Authorization: Bearer $CLOUDFLARE_FIREWALL_TOKEN"   -H 'Content-Type: application/json'   --data '{"files":["https://mew-pocket.de5.net/files/<name>?stream=1"]}'
```

## Deliberately not done

- **Video bytes in Redis.** A Redis round trip (REST or the HTTPS bridge) is
  slower than a CDN hit, the memory is small, and the edge cache is the layer
  that actually removes the stall. Redis holds metadata only.
- **Redis for the media metadata on the self-hosted stack.** Measured on the
  live bridge (`https://supabase.mew-pocket.de5.net/functions/v1/redis-http`):
  `SET` ~0.86–1.02 s, `GET` ~0.82–0.94 s per operation. That is slower than the
  Postgres lookup it would replace, so `REDIS_HTTP_URL` is deliberately not set
  for the control plane; the in-process cache in `src/mediaCache.js` covers the
  hot path (local-first, circuit breaker, single-flight). Point
  `UPSTASH_REDIS_REST_URL` at Upstash instead if a shared metadata cache is
  wanted — `src/cache.js` uses whichever is configured.
- **HLS/CMAF segmentation.** It is the next step if a single file needs to
  exceed `MAX_CHUNKED_BYTES` (160 MiB) or if adaptive bitrate for very uneven
  mobile connections becomes a requirement. It means re-encoding the ladder into
  4–6 s segments, a manifest route, and segment cache keys — a much larger
  change than the chunk cache for the same user-visible result on a 20–80 MB
  rendition.
- **Proxying through the runner for big originals.** Untouched: `?original=1`
  still streams exactly as before.

## Hugging Face's own CDN does the byte serving

A bucket object is never proxied through this origin. `GET /files/<name>` answers
`302` to the bucket's `/resolve/<key>` URL and the browser talks to Hugging Face
directly. Measured on a live object (December 2026):

```
GET /files/iuot16.ts?stream=1
  302 -> https://huggingface.co/buckets/<ns>/<bucket>/resolve/f/00/2c/<id>.ts

GET <that URL>  (Range: bytes=0-1023)
  302 -> https://us.aws.cdn.hf.co/xet-bridge-us/<repo>/<xet-hash>
          ?response-content-type=video%2Fmp2t&Expires=<now+3600>&Policy=…&Signature=…

GET <signed URL> (Range: bytes=0-1023)
  206 Partial Content
  accept-ranges: bytes
  content-range: bytes 0-1023/710807132
  etag: "1dd6620b…"          (the Xet content hash)
  x-hf-cdn-pop: aws-ap-southeast-1   (CloudFront, Singapore PoP)
```

Three properties of that chain determine the design:

1. **The signed CDN URL expires in an hour and is minted per request.** It
   carries the `Range` and `response-content-*` values in its signed policy, so
   it must never be cached or reused across ranges. Every range therefore goes
   through the `/resolve` hop, which is a cheap 302 at Cloudflare's edge.
2. **The first hop is ours, and it used to be `no-store`.** A player issues one
   request per byte range, so every seek paid a tunnel round trip (300–1400 ms
   warm) just to be told where the bytes are. The redirect is now cacheable at
   the edge (`Cache-Control: public, max-age=60`) whenever the target is stable —
   a public bucket's `/resolve` URL never changes. Signed/private targets stay
   `private, no-store`. The edge answers in ~20 ms and the browser is on the HF
   CDN within one RTT.
3. **Errors must not be pinned.** A `404`/`503` on `/files/*` now carries
   `Cache-Control: no-store`. Before this, a file that was briefly missing (for
   example while a preview was being swapped) kept returning a cached 404 at the
   edge long after the bytes were back.

The watch page for a bucket file also emits
`<link rel="preconnect" href="https://huggingface.co" crossorigin>` and
`dns-prefetch` for `us.aws.cdn.hf.co` / `cas-bridge.xethub.hf.co`, so the TLS
handshake to the bucket host overlaps with page load instead of starting when
the first range is requested.
