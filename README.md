# Dead man’s switch

This Worker asks you to check in after 48 hours. It reminds you after 60 hours.
It releases one email to each recipient after 72 hours without a check-in. Set
these thresholds in the private YAML file. A check-in resets the clock. The
Worker runs every 15 minutes, so actions can be up to 15 minutes late. The
switch starts **unarmed**.

The Worker uses Cloudflare Workers and D1, Telegram, Resend, and Healthchecks.io.
Your computer does not have to stay awake. These services have free plans, but
their limits and availability can change. No service can guarantee that an email
reaches an inbox or that a person reads it.

## Local checks

Use Node.js 22.18 or newer. Run:

```sh
npm ci
npm run check
npm test
```

Tests use an in-memory SQLite database and fake network responses. They do not
send messages. Type checking uses the example configuration. Run a Wrangler dry
run after you set up the private configuration files.

## Create service accounts

1. Create a private Telegram bot with BotFather. Send `/start` to the bot from
   your own Telegram account. Get your numeric Telegram user ID from the
   `getUpdates` Bot API response. Keep the bot token private.
2. Create a Cloudflare account. Run `npx wrangler login`. Create a D1 database
   with `npx wrangler d1 create dead-mans-switch`. Save its database ID for the
   private `wrangler.jsonc` file.
3. Verify a sending domain in Resend. Use a sender address on that domain.
   Create an API key with email sending access.
4. Create a Healthchecks.io check with a 15-minute period and 20-minute grace.
   Connect its separate Telegram integration to your account. Copy the ping URL.
   A missed scheduled check will then alert you independently of this Worker.
5. Make a long random recovery token and store it in your password manager.
   For example, run `openssl rand -hex 32`. Compute its SHA-256 hash with
   `printf '%s' 'YOUR_TOKEN' | shasum -a 256`. Do not store the token in
   Cloudflare or this repository. Only its hash goes into a Worker secret.

## Configure the Worker

For a new setup, create the two private configuration files:

```sh
cp config/release.example.yaml config/release.yaml
cp wrangler.example.jsonc wrangler.jsonc
chmod 600 config/release.yaml wrangler.jsonc
```

Fill in the real values. For an existing setup, edit the current private files
in place. Both files are ignored by Git. The YAML contains operator settings
that are not secrets:

- `from_email`: a bare address on a verified Resend sending domain.
- `owner`: the numeric `telegram_id`, `to_name`, `to_email`, and
  `reminder_from_name` for owner reminders.
- `arming_enabled`: keep `false` until the verification steps pass.
- `display_time_zone` and `display_time_zone_label`: the IANA zone and label
  used by `/status`.
- `schedule`: ordered prompt, reminder, and release thresholds in whole hours.
- `copy`: Telegram and email text, subjects, labels, and test-email text. Use
  `{{hours_until_release}}` in deadline messages.
- `recipient_emails`: each recipient needs `from_name`, `to_name`, `to_email`,
  `subject`, and `body`. Use a bare address for `to_email`. Use `body: |-` for
  multiple lines. `link_url` is optional; if present, it must be an HTTPS URL.
  Omit it to send only the body, without a link label.

The Worker sends `to_name <to_email>` to Resend for test and release emails.
It sends the owner's `to_name <to_email>` for reminders. It uses bare addresses
for recipient matching and job repair. The YAML file and generated Worker
module are ignored by Git. Keep sensitive data like passwords out of messages.

Set the D1 database ID in `wrangler.jsonc`. Its tracked example defines the D1
binding and 15-minute cron trigger. For a new database, apply `schema.sql`:

```sh
npx wrangler d1 execute dead-mans-switch --remote --file=schema.sql
```

For an existing database, `npm run deploy` checks each migration step against
the live D1 schema. It applies missing columns before publishing the Worker.
It also completes a migration that was only partly applied. To run this check
without deploying, use:

```sh
npm run migrate
```

Use `npm run migrate -- --plan` to see missing columns without changing D1.

Migration files must contain `ALTER TABLE ... ADD COLUMN ...` statements.
The deploy step stops if it finds another statement type. Apply `schema.sql`
once when you create a new database.

Do not put secrets in either configuration file. D1 keeps the switch state
across deployments. For an existing Worker, its secrets remain in place.

| Name                      | Value                                                         |
|---------------------------|---------------------------------------------------------------|
| `TELEGRAM_BOT_TOKEN`      | Token from BotFather                                          |
| `TELEGRAM_WEBHOOK_SECRET` | Random string of letters, digits, `_`, and `-`                |
| `RESEND_API_KEY`          | Resend API key                                                |
| `RESEND_WEBHOOK_SECRET`   | Resend webhook signing secret, including `whsec_`             |
| `RECOVERY_TOKEN_SHA256`   | Lowercase SHA-256 hex digest of the recovery token            |
| `HEALTHCHECK_PING_URL`    | Healthchecks.io ping URL; it authenticates check-ins          |

Validate the real YAML and bundle the Worker. Then deploy the unarmed Worker:

```sh
npx wrangler deploy --dry-run --config wrangler.jsonc
npm run deploy
```

The dry run does not deploy or run migrations. `npm run deploy` validates the
YAML, applies missing D1 columns, then deploys. A missing or invalid real file
stops the deployment before the database changes.
A new Worker starts unarmed. For a new Worker, use `npx wrangler secret put NAME`
for each available secret in the table. Wrangler prompts for its value and
deploys a new Worker version. Set `RESEND_WEBHOOK_SECRET` after you create the
Resend webhook. Set all six secrets before you verify delivery.

On an existing Worker, a Wrangler deployment removes dashboard plaintext
variables that are absent from `wrangler.jsonc`. It preserves secrets. After
you verify the new Worker, use `npx wrangler secret list` to identify any
obsolete secrets and remove them separately.

Record the deployed `https://...workers.dev` URL.

In Telegram, set the bot webhook to
`https://...workers.dev/telegram/webhook` with the same secret in the Bot API
`secret_token` parameter.

In Resend, add `https://...workers.dev/resend/webhook` and enable
`email.delivered`, `email.bounced`, `email.failed`, and `email.suppressed` events.
Store that webhook’s signing secret with
`npx wrangler secret put RESEND_WEBHOOK_SECRET`.
The `GET /health` endpoint checks that the Worker can read D1.

## Setup checks: Verify before arming

1. Send `/status` to the bot. It must report `unarmed`.
2. Send `/testrelease`. Ask each recipient to confirm their sender and To names,
   subject, body, and any link. Check the raw `To` header and spam folder.
3. If you configured a link, open it in a private browser window. Confirm that
   recipients can access it and that it will remain available.
4. Open `https://...workers.dev/check-in` in a browser. Enter the recovery
   token. While unarmed, the page must say no check-in was recorded.
5. Check that the Healthchecks.io monitor receives pings. Test its alert path
   before relying on it.
6. Run a local accelerated release with `npm test`. The tests use safe text and
   verify the prompt, reminder, release, duplicate webhook, and retry paths.

After these checks pass, set `arming_enabled: true` in the private YAML and
redeploy. Send `/arm` to the bot. The bot confirms the initial check-in and
reports the next prompt. Send `/status` to see the last and next check-in times
in the configured display time zone. A valid `/checkin`, button
press, or recovery form submission resets the clock.

## Delivery failures and maintenance

The Worker records one outbox job per recipient. Temporary send errors retry
every 15 minutes with the same Resend idempotency key. A retry stops after 24
hours of uncertain results. This avoids a possible duplicate after Resend’s
idempotency window expires. A bounce also stops automatic delivery. The
Healthchecks.io monitor alerts you when the scheduled check cannot complete.

Use `npx wrangler d1 execute dead-mans-switch --remote --command
"SELECT id, recipient, status, email_id, last_error FROM outbox ORDER BY id DESC"`
to inspect jobs. After you resolve a bounce or uncertain result, send
`/retry ID` to send to the same address, or `/retry ID corrected@example.com`
to replace it. This creates a new idempotency key. Check Resend’s message
history first to avoid a duplicate. The `/status` command reports how many
jobs need attention. The switch cannot be rearmed while these jobs remain.

Review any message links, recipient addresses, Resend domain status, and test
delivery at least monthly. Deploy YAML changes and run a safe `/testrelease`
again after each change. Schedule changes take effect at the next `/arm` or
check-in. Armed cycles without a schedule snapshot use the old 48/60/72-hour
thresholds. Recipient and release-content changes take effect when release
starts. D1 stores each sender, To name and address, subject, and body for
retries. A manual address correction keeps the stored To name. Existing jobs
keep their legacy send fields.

## Security and limits

The Telegram webhook checks its secret header and your Telegram user ID. The
Resend webhook checks its signed request body. The recovery form sends the
token in a POST body and stores only its SHA-256 hash in the Worker. Restrict
access to your Cloudflare, Telegram, and Resend accounts with multi-factor
authentication. Treat a stolen Telegram account or recovery token as the
ability to delay release.

The Worker bundles the plain-text messages and URLs from the ignored
YAML config file. It also stores them in D1 after release. Resend receives each
message when it sends the email. Do not put sensitive contents in a
message.

Before you publish a fork, check that Git does not track your private YAML,
Wrangler configuration, `.dev.vars` files, or `.env` files. The tracked example
files use placeholder addresses and a placeholder D1 ID.
