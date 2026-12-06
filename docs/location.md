# Overland Location Tracking

The Worker can optionally receive GeoJSON location updates from the [Overland](https://overland.p3k.app/) iOS app and share a signed whereabouts page with designated recipients on release.

## Configure the Overland app

Install Overland on your iPhone, set its **Server URL** to `https://...workers.dev/location/ingest`, and set its **Access Token** to the value of `LOCATION_INGEST_TOKEN`.

Suggested Overland settings (Tracker and Settings tabs):

| Setting                              | Suggested value | Notes                                                                                     |
|--------------------------------------|-----------------|-------------------------------------------------------------------------------------------|
| `Send Interval` (Tracker tab)        | `5m`            | Slider from `1s` to `30m` (or `Off`); `5m`–`15m` uploads promptly without excess battery  |
| `Tracking Enabled`                   | `On`            | Enables location logging                                                                  |
| `Continuous Tracking Mode`           | `Significant`   | Low-battery mode; wakes on cell-tower or Wi-Fi environment changes                        |
| `Visit Tracking`                     | `On`            | Records low-power iOS arrival/departure points when stopped (~3+ min)                     |
| `Desired Accuracy`                   | `100m`          | Faster indoor fixes and gentler on battery than `10m`                                     |
| `Activity Type`                      | `Other`         | Best general-purpose default                                                              |
| `Show Background Location Indicator` | `Yes`           | Helps keep background location active                                                     |
| `Pause Updates Automatically`        | `No`            | Prevents iOS from pausing updates while stationary                                        |
| `Logging Mode`                       | `All Data`      | Keeps queued fixes for `Location history` (use `Only Latest` to send only the newest fix) |
| `Locations per Batch`                | `50`            | Well under the Worker's `2000`-point limit; `100`–`200` is also fine with `All Data`      |
| `Resume with Geofence`               | `Off`           | Only applies when `Pause Updates Automatically` is `Yes`                                  |
| `Min Distance Between Points`        | `10m`           | Use `50m`–`100m` to reduce stationary jitter if you switch to `Both` or `Standard`         |
| `Min Time Between Points`            | `1m`            | Minimum interval between recorded points                                                  |
| `Enable notifications`               | `On`            | Alerts you if iOS stops background tracking                                               |

In iPhone **Settings → Overland**, check these system settings as well:

- **Location:** set to **Always** with **Precise Location** turned **On**.
- **Cellular Data:** keep enabled for Overland so batches still upload away from Wi-Fi.
- **Background App Refresh:** keep enabled (globally and for Overland) so iOS permits background uploads.
- **Low Power Mode:** when enabled, iOS throttles background location tracking and network uploads, delaying fixes.

## How ingestion and history work

- **GeoJSON endpoint:** `POST /location/ingest` accepts Overland's GeoJSON `locations` array (up to 2,000 items per request) and optional `current` feature, returning `{"result":"ok"}` on success.
- **Retention window:** The Worker stores the latest fix on `switch_state` and records fixes in `location_fixes` from **three hours before the last check-in** onward. Before the first check-in, it keeps a rolling three-hour window.
- **Offline batches & deduping:** Overland can queue fixes while offline and upload them later; the Worker ignores duplicate timestamps (`fix_at_ms`).
- **Pruning:** Each check-in or `/arm` deletes `location_fixes` older than the new 3-hour-before-check-in cutoff. History begins with the first upload after `location_fixes` is deployed—earlier uploads cannot be recovered.
- **Status check:** Send `/status` to the Telegram bot to see the last location fix timestamp without exposing coordinates.
- **iOS behavior:** Even with optimal settings, iOS can still delay or stop background location reports. Test Overland during normal travel and after an offline interval for several days before relying on it—a stale fix can still appear on the release page.

## Whereabouts and preview pages

- **Release whereabouts link:** Each release cycle generates a new HMAC-signed URL (`/whereabouts/<cycle_id>/<signature>`) for recipients configured with `location_link: true`. It displays the latest fix (timestamp, coordinates, accuracy, received time) and the stored history table.
- **Expiration & revocation:** The release link stays active for **7 days** after release, and stops working immediately if you rearm (`/arm`) or send `/revokelocation`.
- **Preview link (`/whereabouts/preview`):** Used by `/testrelease` emails and direct testing. It shows no coordinates until you submit your recovery token, after which it redirects to a 15-minute signed preview showing the live latest fix and history (even while armed or unarmed).
- **Privacy on page load:** Both pages refresh every 60 seconds, set `Cache-Control: no-store`, and load no third-party map assets. Clicking **Open in OpenStreetMap** shares those coordinates with OpenStreetMap.
