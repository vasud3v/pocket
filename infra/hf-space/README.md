# Free Hugging Face Space Conversion Worker

Runs MewPocket's existing [`worker.js`](../../worker.js) on a **free Hugging Face Docker Space** (`2 vCPU`, `16 GB RAM`, `50 GB` disk — `$0/month`). It claims `conversion_jobs` from Supabase atomically, runs `ffmpeg` on the same network as your HF buckets, and uploads playable previews without using GitHub Actions CPU.

## Setup (~2 minutes)

1. Go to [huggingface.co/new-space](https://huggingface.co/new-space).
2. Choose:
   - **Owner:** `mewpocket`
   - **Space name:** `mewpocket-encoder`
   - **SDK:** **Docker** (Blank)
   - **Hardware:** **CPU basic · 2 vCPU · 16 GB · Free**
   - **Visibility:** **Private**
3. Under **Settings → Variables and secrets**, add these **Secrets**:
   - `SUPABASE_URL` — your `HUB_SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY` — your `SUPA_SUPABASE_SERVICE_ROLE_KEY`
   - `HF_ACCOUNTS` — your `HUB_HF_ACCOUNTS` JSON
   - `DISCORD_BOTS` *(optional, for small ≤20 MiB Discord video conversions)*
   - `CONTROL_PLANE_URL` *(optional, e.g. `https://mew-pocket.de5.net`)*
   - `NODE_UPLOAD_SECRET` *(optional, for appearing in `/ops`)*
   - `NODE_ID` *(optional, e.g. `hf-space-1`)*
4. Push this repo with `infra/hf-space/Dockerfile` copied to the Space root as `Dockerfile`.
5. Wait for the Space to build → verify `{"ok":true,"service":"mewpocket-hf-worker"}` on port `7860`.

## Notes
- Free CPU Basic sleeps after **48 h of inactivity**; ping the Space URL periodically (or from a cron/watchdog) if you want it awake 24/7.
- Because `claimConversion()` uses an atomic conditional `PATCH`, this Space safely runs alongside your hub and spoke runners with zero duplicate encodes.
