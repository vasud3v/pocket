# GPU conversion node

The fleet's conversions have always run on GitHub Actions runners: 4 vCPU, no
GPU, software `libx264`. That is hours of encode time for a large file. This
document is the setup for the alternative: any machine with a real hardware
encoder (NVIDIA NVENC / Intel QSV / AMD AMF) joins the same durable conversion
queue as a **worker** and takes the encodes off the runners.

## How it fits the existing queue

Nothing new is invented. Conversions already live in the `conversion_jobs`
table with leases (`claimConversion` / `heartbeatConversion`), and the boot
recovery sweep already resumes rows a dead process left behind
(`derivative.resumePending`). The worker is simply a process that runs that
sweep in a loop on a machine whose encoder is fast:

```
upload lands -> runner writes conversion row (DERIVATIVE_OFFLOAD=1)
             -> worker's sweep claims the row
             -> downloads source via the storage adapters
             -> NVENC encode (the same ffmpeg arguments, same ladder, same caps)
             -> stores derivative, marks the row done
```

If the worker dies mid-encode, the lease expires and any other worker (or the
hub, if offload is off) resumes the row — segments included, same as today.

## Running one

```
scripts\start-gpu-worker.cmd        (Windows)
node worker.js                      (any OS)
```

Required environment:

| variable | why |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the durable queue and metadata (the worker refuses to start against private SQLite) |
| `DISCORD_BOTS` and/or HF account config | sources are downloaded through the same storage adapters; a worker with no storage creds refuses to start, because its sweep would mark every pending row failed |

Optional:

| variable | default | why |
|---|---|---|
| `CONTROL_PLANE_URL`, `NODE_UPLOAD_SECRET`, `NODE_ID` | — | heartbeat + log streaming to the hub |
| `WORKER_SWEEP_SECONDS` | 20 | how often due rows are polled |
| `WORKER_LEASE_LIMIT` | 4 | rows claimed per sweep |
| `DERIVATIVE_CONCURRENCY` | 3 | concurrent encodes; NVENC runs several cheaply |
| `DERIVATIVE_THREADS`, `DERIVATIVE_QUEUE_MAX` | module defaults | same meaning as on the runners |

At boot the worker logs which encoder the probe picked (hardware first — the
same `pickEncoder` order the servers use), then one line per sweep with work,
plus every tenth sweep even when idle.

## Keeping uploads away from the worker

The heartbeat carries an **empty `web_url`**. The hub's router only forwards
uploads to nodes with a public URL, so the worker appears in `/api/nodes`
(status, queue depth) and its logs stream into `/api/logs` (spoke log
forwarding rides the same heartbeat), but it never receives an upload.

## Taking the encodes off the runners

Set on the hub/spoke sessions that should hand work over:

```
DERIVATIVE_OFFLOAD=1
```

Two behaviors change:

- `enqueueDerive` writes the durable row and returns without queueing the
  encode in-process — the row is the handoff to the GPU worker.
- The boot recovery sweep does not run in that process, so a runner cannot
  claim rows back out of the queue the flag exists to protect.

Leave the flag off on any machine that should keep converting locally (for
example a session with no worker online): with no worker sweeping, offloaded
rows just wait, and files still play as delivered when they were already
playable.
