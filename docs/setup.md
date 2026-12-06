# Setup and Deployment

Follow these steps to provision accounts, initialize D1, set Worker secrets, deploy, and verify before arming.

## 1. Create service accounts and tokens

1. **Telegram:** Create a private bot with [BotFather][1] (see the [Telegram bot tutorial][2]). Send `/start` to the bot from your own Telegram account, then get your numeric Telegram user ID from the [`getUpdates`][3] Bot API response. Keep the bot token private.
2. **Cloudflare:** Create an account in the [Cloudflare Dashboard][4] and authenticate locally with `npx wrangler login` (see the [Wrangler CLI reference][5]). Create a [Cloudflare D1][6] database with `npx wrangler d1 create dead-mans-switch` and save its database ID for `wrangler.jsonc`.
3. **Resend:** Create an account on [Resend][7], add and [verify a sending domain][8] ([domain docs][9]), choose a sender address on that domain, and create an [API key][10] ([API key docs][11]) with email sending access.
4. **Healthchecks.io:** On [Healthchecks.io][12], create a check with a 15-minute period and 20-minute grace, connect its separate [Telegram integration][13] to your account, and copy the ping URL. A missed scheduled run will alert you independently of the Worker.
5. **Tokens and secrets:** Generate a recovery token (plus its SHA-256 digest and the webhook/location secrets) in one command:

   ```sh
   npm run tokens
   ```

   If `.secrets.env` exists (created by `npm run setup`), `npm run tokens` populates any blank generated keys (`RECOVERY_TOKEN_SHA256`, `TELEGRAM_WEBHOOK_SECRET`, `LOCATION_INGEST_TOKEN`, `LOCATION_SHARE_SECRET`) in place without overwriting existing values. Save `RECOVERY_TOKEN` in your password manager—it is never written to `.secrets.env`, Cloudflare, or Git. Pass `--stdout` to print fresh values without modifying `.secrets.env`.

## 2. Create private configuration files

Create the untracked local files (`config/release.yaml`, `wrangler.jsonc`, and `.secrets.env`, all ignored by Git with `0600` permissions) from the tracked templates:

```sh
npm run setup
```

Existing files are left untouched. Fill in the real values in `config/release.yaml`—see [Configuration](configuration.md) for every field—and keep `arming_enabled: false` until the verification checks below pass.

Set your D1 database ID in `wrangler.jsonc`. Its tracked example defines the D1 binding and 15-minute [Cloudflare Cron Trigger][14] (`*/15 * * * *`); see the [Wrangler configuration docs][15] for details.

## 3. Initialize or migrate D1

For a brand-new database, apply `schema.sql` once:

```sh
npx wrangler d1 execute dead-mans-switch --remote --file=schema.sql
```

For an existing database, `npm run deploy` checks each migration step against the live D1 schema and applies missing columns (or completes a partially applied migration) before publishing. To inspect or run migrations without deploying:

```sh
npm run migrate -- --plan
npm run migrate
```

Migration files may contain only `ALTER TABLE ... ADD COLUMN ...` or `CREATE TABLE IF NOT EXISTS ...` statements; `npm run migrate` stops if it encounters any other statement type.

## 4. Validate and deploy the unarmed Worker

Run local checks and build the bundle with your private configuration before publishing:

```sh
npm ci
npm run check
npm test
npm run build
npm run deploy
```

`npm run deploy` validates `config/release.yaml`, bundles it into the ignored generated module, applies any missing D1 columns, and deploys the Worker. An invalid or missing `config/release.yaml` aborts deployment before touching D1.

Record the deployed `https://...workers.dev` URL (also shown in the [Cloudflare Workers & Pages dashboard][16]).

## 5. Set Worker secrets

Do not put secrets in `config/release.yaml` or `wrangler.jsonc` (see [Cloudflare Workers Secrets][17]). D1 preserves switch state and Wrangler preserves secrets across deployments.

You can upload secrets in a single batch using either `.secrets.env` (ignored by Git and separate from `.dev.vars`, so `wrangler dev` does not load production secrets) or interactive hidden prompts:

**Option A — From `.secrets.env`:**

```sh
npm run setup
npm run tokens
# Fill in remaining secrets (leave RESEND_WEBHOOK_SECRET blank until step 6)
npm run set-secrets -- --plan
npm run set-secrets
```

**Option B — Interactive prompts (no secrets saved to disk):**

```sh
npm run set-secrets
```

When `.secrets.env` does not exist (or with `--prompt`), `npm run set-secrets` inspects existing secrets via `wrangler secret list`, prompts with hidden input for any missing keys (press Enter to skip optional or later keys), validates formats locally, and uploads them in a single `wrangler secret bulk` request. Use `--only KEY1,KEY2` or `--all` to rotate existing secrets.

| Name                      | Value                                                        |
|---------------------------|--------------------------------------------------------------|
| `TELEGRAM_BOT_TOKEN`      | Token from [BotFather][1]                                         |
| `TELEGRAM_WEBHOOK_SECRET` | Random string of letters, digits, `_`, and `-`                    |
| `RESEND_API_KEY`          | [Resend API key][10]                                              |
| `RESEND_WEBHOOK_SECRET`   | [Resend webhook][18] signing secret, including `whsec_`           |
| `RECOVERY_TOKEN_SHA256`   | Lowercase SHA-256 hex digest of the recovery token                |
| `HEALTHCHECK_PING_URL`    | [Healthchecks.io][12] ping URL; it authenticates check-ins        |
| `LOCATION_INGEST_TOKEN`   | Random token of at least 32 characters for [Overland][19] uploads |
| `LOCATION_SHARE_SECRET`   | Separate random secret of at least 32 characters for links        |

Notes:
- Set `RESEND_WEBHOOK_SECRET` after creating the Resend webhook in step 6 (for example, `npm run set-secrets -- --only RESEND_WEBHOOK_SECRET`).
- `npm run tokens` generates `RECOVERY_TOKEN` / `RECOVERY_TOKEN_SHA256`, `TELEGRAM_WEBHOOK_SECRET`, `LOCATION_INGEST_TOKEN`, and `LOCATION_SHARE_SECRET`. If you enable `location_link: true`, also enter `LOCATION_INGEST_TOKEN` as Overland's Access Token.
- On an existing Worker, `wrangler deploy` removes dashboard plaintext variables absent from `wrangler.jsonc`, while keeping secrets intact. Use `npx wrangler secret list` to find and remove any obsolete secrets.

## 6. Connect webhooks

- **Telegram:** Register the bot webhook via the [`setWebhook`][20] method ([webhooks guide][21]) pointing to `https://...workers.dev/telegram/webhook` with `TELEGRAM_WEBHOOK_SECRET` in the `secret_token` parameter.
- **Resend:** Add `https://...workers.dev/resend/webhook` in [Resend Webhooks][18] ([webhook docs][22]) and enable `email.delivered`, `email.bounced`, `email.failed`, and `email.suppressed` events, then store its signing secret in `RESEND_WEBHOOK_SECRET`.
- **Health check:** `GET https://...workers.dev/health` verifies that the Worker can read D1.
- **Location reporting (optional):** See [Overland Location Tracking](location.md).

## 7. Verify before arming

1. Send `/status` to the bot. It must report `Unarmed`.
2. Send `/testrelease`. Ask each recipient to confirm their sender and `To` names, subject, body, and any link (check the raw `To` header and spam folder).
3. If you configured a link, open it in a private browser window and confirm recipients can reach it. A location test link opens `/whereabouts/preview` without coordinates; enter your recovery token to inspect the real fix and verify its timestamp matches `/status` after an Overland upload.
4. Open `https://...workers.dev/check-in` in a browser and submit your recovery token. While unarmed, it must report that no check-in was recorded.
5. Confirm that the Healthchecks.io monitor is receiving pings and test its alert path before relying on it.
6. Run `npm test` locally. The test suite uses an in-memory SQLite database and mocked network calls to verify the prompt, reminder, release, duplicate webhook, and retry paths without sending real messages.

Once all checks pass, set `arming_enabled: true` in `config/release.yaml`, run `npm run deploy`, and send `/arm` to the bot.

[1]: https://t.me/BotFather
[2]: https://core.telegram.org/bots/tutorial
[3]: https://core.telegram.org/bots/api#getupdates
[4]: https://dash.cloudflare.com/
[5]: https://developers.cloudflare.com/workers/wrangler/commands/
[6]: https://developers.cloudflare.com/d1/
[7]: https://resend.com/
[8]: https://resend.com/domains
[9]: https://resend.com/docs/dashboard/domains
[10]: https://resend.com/api-keys
[11]: https://resend.com/docs/dashboard/api-keys
[12]: https://healthchecks.io/
[13]: https://healthchecks.io/docs/telegram
[14]: https://developers.cloudflare.com/workers/configuration/cron-triggers/
[15]: https://developers.cloudflare.com/workers/wrangler/configuration/
[16]: https://dash.cloudflare.com/?to=/:account/workers-and-pages
[17]: https://developers.cloudflare.com/workers/configuration/secrets/
[18]: https://resend.com/webhooks
[19]: https://overland.p3k.app/
[20]: https://core.telegram.org/bots/api#setwebhook
[21]: https://core.telegram.org/bots/webhooks
[22]: https://resend.com/docs/dashboard/webhooks/introduction
