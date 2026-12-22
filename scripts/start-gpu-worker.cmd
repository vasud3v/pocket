@echo off
REM GPU conversion worker launcher (Windows).
REM
REM Fill in the values below once, or export them in the shell before running.
REM Credentials live in the workspace's credentials-backup\ folder (never committed):
REM   supabase-remote.env      -> REMOTE_URL / REMOTE_SERVICE_KEY
REM   catbox-bot.env           -> DISCORD_BOT_TOKEN (small-file storage)
REM   hf-token.txt             -> HF token (large-file bucket storage)
REM
REM Required:
REM   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  - the durable conversion queue
REM   DISCORD_BOTS / HF accounts               - so sources can be downloaded
REM Optional:
REM   CONTROL_PLANE_URL, NODE_UPLOAD_SECRET, NODE_ID - heartbeat + logs to the hub
REM   WORKER_SWEEP_SECONDS (20), WORKER_LEASE_LIMIT (4), DERIVATIVE_CONCURRENCY (3)

if not defined SUPABASE_URL set SUPABASE_URL=
if not defined SUPABASE_SERVICE_ROLE_KEY set SUPABASE_SERVICE_ROLE_KEY=
if not defined NODE_ID set NODE_ID=gpu-workstation
if not defined DERIVATIVE_CONCURRENCY set DERIVATIVE_CONCURRENCY=3

node "%~dp0..\worker.js"
