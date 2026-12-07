# Operations, Security, and Limits

## Delivery failures and outbox retries

The Worker records one `outbox` job per recipient on release:

- **Automatic retries:** Temporary send errors retry every 15 minutes using the same [Resend idempotency key][1] (`release/<cycle_id>/<index>`).
- **24-hour idempotency limit:** Retries stop after 24 hours of uncertain results (marking the job `uncertain`) to avoid duplicates after Resend's idempotency window expires.
- **Bounces & failures:** A bounce, failure, or suppression event from [Resend webhooks][2] marks the job `bounced` and alerts you on Telegram.
- **Dead-worker monitoring:** [Healthchecks.io][3] alerts you if the 15-minute scheduled check stops completing (including when an outbox problem throws an error).

### Inspecting and repairing jobs

Inspect jobs directly in [Cloudflare D1][4]:

```sh
npx wrangler d1 execute dead-mans-switch --remote --command \
  "SELECT id, recipient, status, email_id, last_error FROM outbox ORDER BY id DESC"
```

After resolving a bounce or checking Resend's [Emails log][5] for an uncertain result:

- Send `/retry ID` to the bot to requeue the job for the same address with a new idempotency key.
- Send `/retry ID corrected@example.com` to replace the recipient address (keeping the stored `To` name, sender, subject, and body).

The `/status` command reports how many jobs need attention (`retry`, `failed`, `uncertain`, `bounced`). The switch cannot be rearmed while any outbox job is pending or needs attention.

## Ongoing maintenance

- At least monthly, review message links, recipient addresses, and [Resend domain][6] status, then deploy any changes and run `/testrelease`.
- Confirm `/status` shows recent [Overland][7] location fix timestamps after travel and offline periods.

## Security and limits

- **Authentication & webhook checks:**
  - [Telegram webhooks][8] validate `X-Telegram-Bot-Api-Secret-Token` and restrict commands to `owner.telegram_id` in private chat.
  - Resend webhooks verify Svix signatures with `RESEND_WEBHOOK_SECRET`.
  - The `/check-in` and `/whereabouts/preview` forms accept the recovery token via `POST` and compare against the SHA-256 hash stored in `RECOVERY_TOKEN_SHA256`.
  - Treat a compromised Telegram account or recovery token as the ability to delay release. Enable multi-factor authentication on [Cloudflare][9], [Telegram][10], and [Resend][11].
- **Message contents:** The Worker bundles the Markdown messages and URLs from `config/release.yaml` and snapshots them in D1 upon release. Resend processes each message (HTML and plain text) when sending. Do not put sensitive secrets in release messages.
- **Location data:** Cloudflare stores the latest fix and 3-hour-pre-check-in history in D1. Resend receives the signed whereabouts URL in the release email; anyone with that link can view the location page until it expires (7 days) or you revoke it (`/revokelocation` or `/arm`). The page disables caching (`no-store`) and loads no third-party assets. History remains in D1 until a later check-in or `/arm` prunes older fixes, and scheduled checks automatically purge `location_fixes`, `telegram_updates`, and `email_events` older than 30 days (extended for longer release schedules).
- **Publishing a fork:** Verify that Git does not track `config/release.yaml`, `wrangler.jsonc`, `src/release-config.generated.ts`, `.secrets.env`, `.dev.vars`, or `.env` files. Tracked example files use placeholder addresses and a placeholder D1 ID.

[1]: https://resend.com/docs/dashboard/emails/idempotency-keys
[2]: https://resend.com/docs/dashboard/webhooks/introduction
[3]: https://healthchecks.io/
[4]: https://developers.cloudflare.com/d1/
[5]: https://resend.com/emails
[6]: https://resend.com/domains
[7]: https://overland.p3k.app/
[8]: https://core.telegram.org/bots/api#setwebhook
[9]: https://dash.cloudflare.com/
[10]: https://core.telegram.org/bots
[11]: https://resend.com/
