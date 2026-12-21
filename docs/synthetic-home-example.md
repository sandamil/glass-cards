# Synthetic home example (GC-003)

This example is a **generic** Glass Cards dashboard configuration for planning/adaptation work. It uses only synthetic entity IDs and placeholder names (no real installation data).

## What it covers
- Home summary: clock/weather, status bar, calendar, people.
- Rooms/areas: room cards for common spaces.
- Climate: thermostat pop-up (climate + external temperature sensors).
- Cameras: camera pop-up (glass-camera).
- Energy: tiles + graph/chart examples.
- Media: media player pop-up.
- Security: alarm panel + binary sensors.
- Limited domains included as optional examples: cover (garage door), vacuum.

## Files
- `examples/casa-synthetic.yaml` — main dashboard.
- `examples/casa-synthetic-popups.yaml` — pop-ups (tablet/mobile views).

## Import / navigation
- Create/import the popups YAML as a dashboard (example url_path: `glass-demo-synthetic-popups`) so `overlay_source.dashboard` resolves.
- The main example points `overlay_source` to `dashboard: glass-demo-synthetic-popups`, `view: tablet`.
- Open popups by hash navigation (`#climate`, `#energy`, `#cameras`, `#media`, `#security`) from a dock/button/action or by URL hash. The popup cards are loaded via `overlay_source`.
- Mobile adaptation: popup file includes a `mobile` view with the same hashes; adapt overlay/view selection to your device/layout strategy as needed.

## Dependencies
- Glass Cards (this repo).
- Optional: `apexcharts-card` for `custom:glass-chart` (energy chart example).
- Optional: WebRTC Camera integration/card for `custom:glass-camera` live view.
- Optional HA domains/entities: `weather`, `calendar`, `person`, `climate`, `camera`, `media_player`, `alarm_control_panel`, `sensor`, `binary_sensor`, `light`, `switch`, `cover`, `vacuum`.

## Adaptation notes
- Replace synthetic entity IDs with real entities from your HA inventory.
- Keep unavailable/unknown states visible during validation; do not hide issues silently.
- For low-sample domains (e.g., only 1 cover/vacuum/alarm), validate behavior before production use.
- This example does **not** deploy anything to Home Assistant and does not include real IDs.

## GC-003 limits
- Static/config example only. Runtime browser/device tests are pending.
- Local production patch/build compatibility remains a deployment blocker per GC-002-R1.
