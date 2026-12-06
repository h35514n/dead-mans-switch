# Configuration

The Worker keeps operator settings in `config/release.yaml` and Cloudflare bindings/cron settings in `wrangler.jsonc`. Both files are ignored by Git; the tracked `config/release.example.yaml` and `wrangler.example.jsonc` files contain placeholder values.

For an existing setup, edit `config/release.yaml` and `wrangler.jsonc` in place rather than overwriting them.

## `config/release.yaml` fields

All settings in `config/release.yaml` are non-secret operator configuration (the build step bundles them into an ignored generated module):

- **`from_email`:** Bare email address on a verified Resend sending domain.
- **`owner`:** Numeric `telegram_id`, `to_name`, `to_email`, and `reminder_from_name` for owner reminders.
- **`arming_enabled`:** Keep `false` until all [pre-arming checks](setup.md#7-verify-before-arming) pass.
- **`display_time_zone` and `display_time_zone_label`:** IANA time zone and display label used in `/status` and whereabouts timestamps.
- **`schedule`:** Ordered `prompt_after_hours`, `reminder_after_hours`, and `release_after_hours` thresholds in whole hours (default example: `48`, `60`, `72`).
- **`copy`:** Telegram and email text, subjects, button label, and test-email copy. Use `{{hours_until_release}}` in deadline messages.
- **`location_base_url`:** Deployed Worker HTTPS origin (for example `https://...workers.dev`). Required when any recipient sets `location_link: true`.
- **`recipient_emails`:** List of recipient entries, each requiring:
  - `from_name`
  - `to_name`
  - `to_email` (bare email address)
  - `subject`
  - `body` (use `body: |-` for multiline messages)
  - Optional link configuration:
    - Set `link_url` (HTTPS URL) **or** `location_link: true`, never both.
    - Set `link_label` whenever either `link_url` or `location_link: true` is present.
    - Omit both link fields to send only `body`, without a link label.

The Worker sends `to_name <to_email>` to Resend for test, release, and owner reminder emails, and uses bare addresses for recipient matching and job repair. Keep sensitive data like passwords out of messages.

## When configuration changes take effect

- **Schedule changes:** Take effect at the next `/arm` or check-in. The current armed cycle keeps the `policy_json` snapshot recorded when it started (legacy armed cycles without a snapshot use the 48/60/72-hour thresholds).
- **Recipient and release-content changes:** Take effect when a release starts. Once released, D1 stores each job's sender, `To` name and address, subject, and body in `outbox` for retries. Existing jobs keep their stored fields (including legacy fields).
- **Redeploy & verify:** After any YAML edit, run `npm run deploy` and send `/testrelease` to verify formatting and links.

## Local checks

Use Node.js 22.18 or newer:

```sh
npm ci
npm run check
npm test
```

`npm run check` validates against `config/release.example.yaml` and runs `tsc --noEmit`. Tests run against an in-memory SQLite database with mocked network responses and send no real emails or Telegram messages. Run `npx wrangler deploy --dry-run --config wrangler.jsonc` to validate your private configuration bundle without deploying.
