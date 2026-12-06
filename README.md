# Dead man’s switch

A serverless dead man’s switch built on [Cloudflare Workers][1] and [D1][2]. It checks in with you over [Telegram][3] on a schedule, warns you by Telegram and email if you miss a deadline, and emails your designated recipients via [Resend][4] if you do not check in—optionally including a signed link to your phone’s last known location.

## How it works

The switch starts **unarmed** and runs on a 15-minute [Cloudflare Cron Trigger][5] (`*/15 * * * *`), so actions can occur up to 15 minutes after a threshold. Your computer does not need to stay awake.

1. **Armed cycle:** Arming (`/arm`) records the current time and snapshots the schedule thresholds (`check_in_every_hours`, `reminder_delay_hours`, and `release_delay_after_reminder_hours`, defaulting to `48`, `12`, and `12` hours—prompting at `48` hours, reminding at `60`, and releasing at `72`).
2. **Prompts & reminders:**
   - At `48` hours without a check-in, the bot sends a Telegram prompt with an inline **Check in** button.
   - At `60` hours, it sends both a Telegram reminder and an email reminder to the owner.
3. **Check-in resets:** Checking in via Telegram (`/checkin` or the inline button) or the `/check-in` web form (using your recovery token) resets the timer and starts a new `cycle_id`.
4. **Release:** At `72` hours, the switch transitions to `released`, queues one job per recipient in the D1 `outbox`, and delivers emails via Resend with [idempotency keys][6] and automatic retries.
5. **External dead-worker monitor:** Each scheduled run pings [Healthchecks.io][7]; if the Worker stops running or throws on a delivery error, Healthchecks.io alerts you independently.
6. **Optional location sharing:** The [Overland][8] iOS app uploads GeoJSON fixes to `/location/ingest`. Recipients configured with `location_link: true` receive a signed `/whereabouts/<cycle>/<sig>` link on release showing the latest fix and recent history (valid for 7 days unless revoked).

> **Note:** Service limits and availability (Cloudflare, Telegram, Resend, Healthchecks.io) can change, and no service can guarantee email inbox placement or that a recipient reads a message.

## Key commands

### Telegram bot commands

| Command                 | Purpose                                                             |
|-------------------------|---------------------------------------------------------------------|
| `/status`               | Show switch state, outbox attention count, last location, check-ins |
| `/checkin`              | Reset the check-in clock when armed                                 |
| `/arm`                  | Arm an unarmed or released switch (requires `arming_enabled: true`) |
| `/testrelease`          | Send clearly labeled test emails to recipients using preview links  |
| `/revokelocation`       | Revoke the active release whereabouts link immediately              |
| `/retry ID [new-email]` | Requeue a `bounced`, `failed`, or `uncertain` outbox job            |

### CLI & npm scripts

| Command                     | Purpose                                                        |
|-----------------------------|----------------------------------------------------------------|
| `npm ci`                    | Install dependencies (requires [Node.js][9] 22.18+)            |
| `npm run check`             | Validate example config and run TypeScript type checking       |
| `npm test`                  | Run the full test suite against in-memory SQLite               |
| `npm run migrate -- --plan` | Show pending D1 schema migrations without applying changes     |
| `npm run migrate`           | Apply missing D1 columns/tables to the remote database         |
| `npm run setup`             | Create untracked config and `.secrets.env` files from examples |
| `npm run tokens`            | Generate tokens (populates blank keys in `.secrets.env`)       |
| `npm run set-secrets`       | Validate and upload Worker secrets (via `.secrets.env` or TTY) |
| `npm run build`             | Validate private config and bundle without deploying           |
| `npm run deploy`            | Build config, run D1 migrations, and deploy the Worker         |

### Worker endpoints

| Endpoint                               | Purpose                                                                 |
|----------------------------------------|-------------------------------------------------------------------------|
| `GET/POST /check-in`                   | Recovery-token check-in page (backup if Telegram is unavailable)        |
| `GET/POST /whereabouts/preview`        | Token-gated preview of the live latest fix and history (15-min session) |
| `GET /whereabouts/<cycle>/<signature>` | Signed recipient whereabouts page created upon release                  |
| `POST /location/ingest`                | Bearer-authenticated Overland GeoJSON upload endpoint                   |
| `POST /telegram/webhook`               | Telegram Bot API webhook                                                |
| `POST /resend/webhook`                 | Resend Svix-signed delivery/bounce event webhook                        |
| `GET /health`                          | D1 connectivity check                                                   |

## Documentation

- [Setup & Deployment](docs/setup.md) — Service accounts, D1 initialization and migrations, Worker secrets, webhooks, and pre-arming verification
- [Configuration](docs/configuration.md) — `config/release.yaml` reference, recipient link rules, when changes take effect, and local checks
- [Overland Location Tracking](docs/location.md) — Overland iOS app settings, iPhone permissions, retention window, and whereabouts/preview behavior
- [Operations, Security & Limits](docs/operations.md) — Delivery failure recovery, D1 outbox inspection, maintenance, and security model

[1]: https://developers.cloudflare.com/workers/
[2]: https://developers.cloudflare.com/d1/
[3]: https://core.telegram.org/bots
[4]: https://resend.com/
[5]: https://developers.cloudflare.com/workers/configuration/cron-triggers/
[6]: https://resend.com/docs/dashboard/emails/idempotency-keys
[7]: https://healthchecks.io/
[8]: https://overland.p3k.app/
[9]: https://nodejs.org/
