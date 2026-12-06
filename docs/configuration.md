# Configuration

The Worker keeps operator settings in `config/release.yaml` and Cloudflare bindings/cron settings in `wrangler.jsonc` (see [Wrangler configuration][1] and [Cloudflare Cron Triggers][2]). Both files are ignored by Git; the tracked `config/release.example.yaml` and `wrangler.example.jsonc` files contain placeholder values.

For an existing setup, edit `config/release.yaml` and `wrangler.jsonc` in place rather than overwriting them.

## `config/release.yaml` fields

All settings in `config/release.yaml` are non-secret operator configuration (the build step bundles them into an ignored generated module):

- **`from_email`:** Bare email address on a verified [Resend][3] sending domain.
- **`owner`:** Numeric `telegram_id`, `to_name`, `to_email`, and `reminder_from_name` for owner reminders.
- **`arming_enabled`:** Keep `false` until all [pre-arming checks](setup.md#7-verify-before-arming) pass.
- **`display_time_zone` and `display_time_zone_label`:** IANA time zone and display label used in `/status` and whereabouts timestamps.
- **`schedule`:** Whole-hour intervals (`check_in_every_hours`, `reminder_delay_hours`, and `release_delay_after_reminder_hours`; example: `48`, `12`, `12`, totaling `48`, `60`, and `72` hours).
- **`copy`:** Telegram and email text, subjects, button label, and test-email copy. Use `{{hours_until_release}}` in deadline messages.
- **`location_base_url`:** Deployed Worker HTTPS origin (for example `https://...workers.dev`). Required when any recipient sets `location_link: true`.
- **`recipient_emails`:** List of recipient entries, each requiring:
  - `from_name`
  - `to_name`
  - `to_email` (bare email address)
  - `subject`
  - `body` (use `body: |-` for multiline messages; supports Markdown links, lists, emphasis, and preserved line breaks, parsed into HTML with a plain-text fallback; links must use `https:`, `http:`, or `mailto:`)
  - Optional location link configuration:
    - Set `location_link: true` and `link_label` to append the signed whereabouts URL after `body`.
    - Omit both `location_link` and `link_label` when not sharing location.

The Worker sends `to_name <to_email>` to Resend for test, release, and owner reminder emails, and uses bare addresses for recipient matching and job repair. Keep sensitive data like passwords out of messages.

## When configuration changes take effect

- **Schedule changes:** Take effect at the next `/arm` or check-in. The current armed cycle keeps the `policy_json` snapshot recorded when it started (legacy armed cycles without a snapshot use the 48/60/72-hour thresholds).
- **Recipient and release-content changes:** Take effect when a release starts. Once released, [Cloudflare D1][4] stores each job's sender, `To` name and address, subject, and body in `outbox` for retries. Existing jobs keep their stored fields (including legacy fields).
- **Redeploy & verify:** After any YAML edit, run `npm run deploy` and send `/testrelease` to verify formatting and links.

## Local checks

Use [Node.js][5] 22.18 or newer:

```sh
npm ci
npm run check
npm test
```

`npm run check` validates against `config/release.example.yaml` and runs `tsc --noEmit`. Tests run against an in-memory SQLite database with mocked network responses and send no real emails or Telegram messages. Run `npm run build` to validate your private configuration and bundle without deploying.

[1]: https://developers.cloudflare.com/workers/wrangler/configuration/
[2]: https://developers.cloudflare.com/workers/configuration/cron-triggers/
[3]: https://resend.com/domains
[4]: https://developers.cloudflare.com/d1/
[5]: https://nodejs.org/
