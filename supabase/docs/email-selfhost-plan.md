# Self-Hosted Auth Email — Research & Implementation Plan

**Goal:** replace third-party transactional SMTP (Resend etc.) for GoTrue auth emails
(signup confirmation, password reset, OTP) with infrastructure we own — same philosophy
as the self-hosted Supabase + Redis on GitHub Actions.

---

## 1. The hard constraint (why not on the Actions runner)

A full mail server **cannot run on the GitHub Actions runner itself**:

| Constraint | Fact |
|---|---|
| Outbound port 25 | **Blocked** on GitHub-hosted runners (all of them) |
| Ports 465/587 outbound | **Unreliable** to arbitrary hosts (documented timeouts) |
| IP reputation | Runners use dynamic, shared IPs; GitHub's own docs say threat-intel services flag them |
| rDNS/PTR | Impossible — no static IP to set a PTR on |
| Ephemeral lifetime | 5h55m sessions; a mail server needs a persistent queue + reputation |

Every provider of self-hosted mail software (see §2) states the same prerequisite:
**outbound port 25 + static IP + settable reverse DNS**. No CI runner offers these.

So "self-hosted email" means: the **MTA lives somewhere always-on**, and our ephemeral
stack talks to it. Two architectures satisfy this (§4 Plan A, §5 Plan B).

## 2. Open-source landscape (checked Dec 2026)

### All-in-one mail servers (MTA + mailboxes)

| Project | Stars | License | Notes |
|---|---|---|---|
| **Stalwart** | ~17k | AGPL-3.0 | Single Rust binary: SMTP+IMAP+JMAP, built-in DKIM/SPF/DMARC/MTA-STS, admin UI, RocksDB/S3 storage. Modern, lowest ops surface. |
| **docker-mailserver** | ~20k | MIT | Postfix/Dovecot/ClamAV in one container, file-configured, no DB/UI. |
| **Mailu** | ~7.7k | MIT | Docker image set with webmail + admin UI, lighter than mailcow. |
| **mailcow** | ~14k | GPL-3.0 | Most complete suite; needs ~6 GiB RAM — overkill for auth mail only. |
| **Maddy** | ~6.1k | GPL-3.0 | Single Go daemon replacing Postfix+Dovecot+OpenDKIM. Minimal. |
| **Mox** | ~6k | MIT | Go, complete, built-in junk filtering. |

### Sending-focused (what an auth-mail use case actually is)

| Project | Stars | License | Notes |
|---|---|---|---|
| **Postal** | ~17k | MIT | Full sending platform (SendGrid replacement); needs ~4 GB RAM VPS + MariaDB. |
| **Hyvor Relay** | ~933 | AGPL-3.0 | New (2026) self-hosted transactional email sender — SMTP in, tracked delivery out. Closest match to "Resend but self-hosted". |
| **Haraka** | ~5.6k | MIT | Node.js MTA; good as a tiny relay, no mailboxes. |

### Pick for this project

- **Plan B (own VPS):** **Stalwart** — one binary, built-in DKIM signing and a queue,
  admin UI, tiny footprint (auth mail is <50 msgs/day).
- **Plan A (Cloudflare in-account):** **Cloudflare Email Service** — DNS, tunnel, and KV
  are already in this Cloudflare account; Email Sending adds an SMTP endpoint and
  handle SPF/DKIM/DMARC DNS automatically at onboard time.

## 3. Deliverability prerequisites (both plans)

1. **SPF** — authorize the sending IP/relay: `v=spf1 include:<relay> ~all`
2. **DKIM** — 2048-bit key published as TXT; the MTA signs every message
3. **DMARC** — start `p=none` with `rua=` reporting, tighten after warm-up
4. **rDNS/PTR** — the VPS IP's PTR must resolve back to the mail hostname
5. **Warm-up** — a fresh IP lands in spam for days–weeks; start with low volume
   (auth mail is naturally low-volume and slowly ramped)
6. **Bounce handling** — accept returns on the return-path domain

## 4. Plan A — Cloudflare Email Service (recommended if ≤$5/mo is fine)

**What:** Cloudflare's Email Sending (onboarded in *our* Cloudflare account, same one
that already runs the tunnel and KV backups). It exposes **SMTP, REST API, and Workers
bindings** and auto-publishes SPF/DKIM/DMARC when you onboard the domain.

**Why it fits our philosophy:** it is our own account/domain, not a mail vendor — the
same relationship as GitHub Actions hosting our Supabase. Zero servers to patch.

**Limits (verified against current docs):**
- Workers **Free** plan: sending only to *verified destination addresses* (own inboxes)
- Workers **Paid** ($5/mo): arbitrary recipients — required for user signup emails
- 25 MiB/message, 50 recipients, per-zone rate limits; daily quota scales with reputation

**Steps:**
1. Cloudflare dashboard → Email Service → Email Sending → **Onboard domain**
   (`mew-pocket.de5.net` or a dedicated `mail.` subdomain). CF adds the SPF/DKIM/DMARC TXT
   records and bounce MX automatically.
2. Get SMTP credentials from the Email Sending dashboard.
3. Set GoTrue secrets (existing names, zero workflow changes):
   ```bash
   gh secret set SMTP_HOST -b"<cf-smtp-host>"
   gh secret set SMTP_PORT -b"587"
   gh secret set SMTP_USER -b"<username>"
   gh secret set SMTP_PASS -b"<secret>"
   gh secret set SMTP_ADMIN_EMAIL -b"noreply@mew-pocket.de5.net"
   gh secret set SMTP_SENDER_NAME -b"MewPocket"
   ```
4. Next session boot picks them up automatically (the `.env` generation reads them).
5. Verify: `curl /auth/v1/settings` shows external providers; sign up a test user and
   confirm the mail arrives (inbucket disabled once SMTP_HOST is set).

**Effort:** ~30 minutes. **Cost:** $5/mo (free while testing to own addresses).

## 5. Plan B — Fully self-hosted MTA + pull-queue (strictly free-ish, ~$5/mo VPS)

**Architecture that works around the runner's SMTP blackout** — the runner never opens
an outbound SMTP connection at all. It uses the same patterns the stack already trusts
(Postgres as queue, HTTPS pull with service key, like `redis-http`/`remote.sh`):

```
┌────────────────────────────┐        HTTPS pull          ┌──────────────────────────┐
│ GitHub Actions runner       │  service-role key only    │ always-on VPS (port 25)  │
│  GoTrue ──▶ mail_outbox tbl │ ────────────────────────▶ │  Stalwart MTA            │
│  (edge fn enqueues mail)    │ ◀──────────────────────── │  DKIM signs, delivers    │
│  5-min snapshot persists tbl│   marks rows sent/bounced │  to gmail/outlook/…      │
└────────────────────────────┘                            └──────────────────────────┘
```

**Steps:**
1. **VPS** with outbound 25 open (checked Dec 2026): Contabo (open, ~25 msg/min cap —
   ample for auth mail), OVHcloud, RackNerd, Servarica; Hetzner opens 25 by ticket after
   1 paid month. Avoid DigitalOcean/Google Cloud (no unblock path). ~€5/mo.
2. **Install Stalwart** (single binary + systemd). Configure:
   - hostname `mail.mew-pocket.de5.net`, TLS via built-in ACME (Let's Encrypt)
   - relay-only: accept submission (587) only from `127.0.0.1` (the local puller)
   - DKIM key generated by Stalwart; publish the TXT it shows
3. **DNS:** A `mail.mew-pocket.de5.net` → VPS IP · MX (optional, for bounces) ·
   SPF `v=spf1 ip4:<VPS-IP> ~all` · DKIM TXT · DMARC `p=none` first · set **PTR** at
   the VPS provider to `mail.mew-pocket.de5.net`
4. **Queue (Supabase):** migration adds
   `public.mail_outbox (id, to_addr, subject, body_html, body_text, status, attempts,
   created_at, sent_at, last_error)` with RLS (service-role only) — same tracker style
   as `_schema_migrations`.
5. **Enqueue from GoTrue:** GoTrue can't call the queue directly, so flip the model:
   keep GoTrue's built-in mailer pointed at a **tiny in-runner SMTP catch-all**
   (smtp4dev/Mailpit container on localhost:25 inside the docker network — fully allowed,
   it's intra-container) whose sink inserts into `mail_outbox` instead of dropping.
   Alternative (simpler): a custom auth hook / edge function generates the mail.
6. **VPS puller** (small systemd service, ~100 lines Python): every 30s
   `GET /rest/v1/mail_outbox?status=queued&order=id&limit=20` with the service key →
   hand each row to Stalwart on localhost:587 → `PATCH` row to `sent`/`failed`.
   Idempotent: only `queued` rows are claimed (status flip first, then send).
7. **Persistence:** `mail_outbox` rides the normal 5-minute snapshot + cache save —
   nothing extra. A crashed runner re-delivers or the VPS retries (attempts counter,
   exponential backoff, dead-letter at 5).
8. **Verification:** `nitromta doctor`-style checks or `mail-tester.com` → aim ≥9/10;
   send to Gmail/Outlook test addresses, watch headers for `DKIM=pass`, `SPF=pass`.

**Effort:** ~1 day of setup + a week of warm-up monitoring.
**Cost:** VPS only (~€5/mo). **Ops:** patch the VOS, watch the queue depth.

## 6. Decision matrix

| | Plan A (CF Email Sending) | Plan B (VPS + Stalwart + pull-queue) |
|---|---|---|
| True self-host | Account-level (like our GH Actions usage) | ✅ Fully |
| Cost | $5/mo | ~€5/mo |
| Effort | 30 min | ~1 day |
| Deliverability | Cloudflare's warmed IPs | Own IP, needs warm-up + rDNS |
| Ops burden | None | Patch, monitor queue, blocklists |
| Fits existing stack | ✅ SMTP secrets drop in | ✅ Queue rides existing snapshots |
| Vendor-lock risk | Low (DNS records portable) | None |

**Recommendation:** Plan A now (unblocks real signup emails today), Plan B later if
zero-cloud-dependency mail becomes a requirement. Both keep the workflow untouched —
only `SMTP_*` secrets change.

## 7. Sources

- GitHub Actions SMTP blocking/reliability: stackoverflow.com/q/76887397, docs.github.com (meta API/IP reputation)
- Cloudflare Email Service send bindings/limits/onboarding: developers.cloudflare.com/email-service/*
- VPS port-25 policies: openpanel.com/docs/articles/email/port-25-blocked-smtp-relay/, vpsforlife.com, noderings.com, LukeSmithxyz/emailwiz#317
- Server comparisons: awesomeselfhosted.dev/email-servers, ahasend.com 2026 comparison, privacyratings.com
