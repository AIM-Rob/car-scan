# Car Scan: project notes for Claude

Browser app that talks to a car through an ELM327-compatible OBD-II adapter and logs
live data, fault codes, per-cylinder measuring values (UDS) and raw CAN frames. Built to chase a
suspected **injector fault on the owner's 2014 VW Golf Mk7 1.6 TDI BlueMotion** (diesel, EA288,
likely Bosch EDC17C64). Start with `research/tdi-injector-diagnosis.md`.

Live site: https://aim-rob.github.io/car-scan/ (GitHub Pages, deployed on push to `main`).

## Run / test
- `npm start` serves on http://localhost:8080 (Web Serial/Bluetooth need https or localhost).
- `npm test` runs the parser unit tests in `tests/` (node:test, no deps).
- Pick **Simulator** in the Adapter dropdown to exercise the whole UI without a car.
  The simulator fakes a TDI with a bad injector 3 (P0269 + P0303, deviation +2.4, re-sets P0269
  1.5 s after a clear). Open `/?sim=warm` for a warm, steady engine (skips the warm-up wait), or
  `/?sim=cold` for a cold engine that is OFF until the app polls RPM while asking you to start it,
  then hunts ±160 rpm below 40 °C (cyl 3 deviation 4.6 cold → 2.4 warm; coolant rises 0.5 °C/s).
  It also fakes 7 modules (engine, gearbox, ABS, HVAC, BCM, instruments, gateway) keyed by ATSH header.
- Owner's adapter: **Veepeak OBDCheck BLE+** (BLE, ELM327 v2.2-compatible, service FFF0). Use Chrome on Android/desktop.
- Owner's symptom: **unreliable high revs when cold**, so tests must not depend on waiting for warm-up.
- Browser E2E: Playwright is pre-installed in cloud sessions. Drive the simulator and check
  the status bar shows a VIN, `#live-rate` > 0, and `#dtc-body` contains P0303.

## Layout
- `index.html`, `css/style.css`: single page, dark UI, tabs.
- `js/obd.js`: **pure** parsing (ELM lines → ISO-TP → mode 01/03/06/09). Keep it DOM-free; unit-test here.
- `js/elm327.js`: serialised command queue (waits for `>` prompt) + ATMA monitor mode. Hardened for clones:
  drops echoed command lines, retries once on STOPPED/BUFFER FULL/CAN ERROR, re-applies settings after an
  unsolicited reset (LV RESET / banner mid-session), reports a stall after 3 timeouts (`onEvent`).
  `parseElmLines` also accepts spaces-off (`7E80641…`) and headers-off replies (ecu null = wildcard).
  After a timeout the link is marked stale: a late `>` with nothing pending is discarded, and the next send
  waits ≤400 ms for it, so replies can't drift one command behind. ATI/'' replies aren't treated as resets.
  BLE wake-up is `ATE0`, never a bare CR (an ELM327 repeats its last command on an empty line).
- Multi-ECU replies (engine 7E8 + DSG 7E9): use `engineFirst()` from obd.js when picking a mode 01 reply.
- Exclusive adapter work (module scan, fault scan, self-test, CAN monitor) must only start when nothing
  else is using the adapter: not polling, not busy, Diagnose not running, measuring not active (see setEnabled).
  Module-targeted sends pass `m.req` as the header (the measuring tab's tester-present timer switches ATSH).
- `js/transport.js`: Web Serial and Web Bluetooth (BLE UART) transports. `BleTransport` tracks `stage`
  (browser/choose/connect/services/notify/init), retries GATT connect ×3 and service discovery ×2, prefers
  FFF0/FFF1/FFF2 (Veepeak), FFE0/FFE1, 18F0/2AF0/2AF1 by UUID, writes **with response** when supported
  (switches mode once on a write error), and logs each step to the Traffic log as `ble` lines.
- `js/connerr.js`: **pure** `explainConnectError(err, stage, kind)` → title + fix steps + raw text, shown
  in `#conn-help`. Over BLE, `Elm327.init(log, { soft: true })` skips ATZ (it can reboot some BLE radios and
  drop the link): wake → ATI (one retry) → ATD → settings.
- `tests/ble.test.mjs` has a fake Veepeak-style GATT device; reuse it for BLE regressions.
- `js/uds.js`: **pure** UDS 0x22 helpers (parse reply/NRC, decode s16/u16/arrays, outlier check).
- `js/measuring.js`: Per-cylinder tab (profile, per-cylinder comparison, logging, DID scanner).
- `profiles/*.json`: measuring-value profiles. `golf-mk7-tdi.json` is derived from OBDb (CC BY-SA 4.0). Keep attribution.
- `js/diagnose.js`: **pure** diagnosis engine: `classifyDtc` (decimal DTC ranges!), `cylinderStats`,
  `railStats`, `checkConditions` (median/trimmed so one blip doesn't fail), `diagnose(evidence)` →
  verdict/suspects/findings/nextSteps, `compareAfterClear`. Codes are de-duplicated before scoring.
  Scoring: circuit/contribution code 3, misfire code 2, deviation beyond limit 3, outlier 1,
  back-leak flag 3; suspect ≥ 3; confidence by number of independent sources (codes/deviation/back-leak).
- `js/diagnose-ui.js`: Diagnose tab (default tab). Cold start test + hot test, guided steps, reports
  (cross-referenced via localStorage `carscan.reports`, with `mode` 'cold'|'hot'), print CSS, history.
  Cold analysis lives in diagnose.js: `idleQuality`, `analyseColdStart` (bands <40/40–70/70+ °C), `diagnoseCold`.
- `js/modules.js`: read-only module list + coding backup. Probes `MODULES` (MQB 11-bit request/response
  pairs) with UDS 0x22 for `ID_DIDS` (F187/F189/F191/F1A3/F197/F18C + VW long coding 0600). Per module it
  sets ATSH + ATCRA + ATFCSH/ATFCSD/ATFCSM1 (flow control must target the module or multi-frame replies
  stall), and restores ATFCSM0/ATCRA/ATSH7DF afterwards. Marks the app busy while scanning.
  `diffBackups`/`codingByteDiff` are pure and tested. Backups in localStorage `carscan.codingBackups`.
  **Coding/adaptation writes are deliberately not implemented** (VW data unpublished, risk of bricking;
  the owner uses OBDeleven/VCDS for coding).
- `js/vwdtc.js`: **pure** UDS fault memory: `parseUdsDtcs` (0x19 02 FF → code + FTB + status, VCDS-style
  Active/Intermittent/Pending, skips status-0 entries), `parseClear` (0x14 FF FF FF), `toEvidence`.
- `js/faultscan.js`: VW fault memory scan of all `MODULES` + per-module clear (falls back to extended session
  1003 if the module refuses) + re-check + clear history. `readEngineVwDtcs` feeds both Diagnose tests.
  `targetModule`/`restoreDefault` (in modules.js) are shared by the module list and the fault scan.
- `js/selftest.js`: Self-test tab. Ordered checks (adapter ATI/AT@1/STI, ATRV, ATDPN, 0100, reply format,
  010C timing, batch PIDs, VIN, engine 22F187/F189, injector DIDs 10FF/1105/1100/1104, extras 1139/121E/121F/
  2046–2049, rail source, 1902FF, ATFCSH support, BCM multi-frame via targetModule). Pure `summariseSelfTest`
  and `reportText`. Result saved in localStorage `carscan.selftest` and in the debug bundle.
- `js/replay.js`: `ReplayTransport` replays a debug bundle (JSON with `.traffic`) or Traffic-log CSV:
  per-command replies in recorded order (then repeats the last), unknown AT → OK, unknown request → NO DATA
  (listed in `transport.misses`). **To debug a user's real-car problem: load their bundle via Adapter →
  Replay a recorded session.** Debug bundle = `buildDebugBundle()` in app.js.
- Symptom markers: `LineChart.markAll(t)` / `chart.markers`; `summariseMarkers(samples, markers)` in diagnose.js
  (window 5 s before → 2 s after each tap vs the rest of the log). Live data (`#live-mark`, CSV `marker` column,
  `markersFromCsv` for reopened files) and the cold start test (`#dx-mark`, report section + finding when the
  same cylinder moves most at most markers).
- VW extended data/snapshot: `dtcRecordRequest`/`parseDtcRecord` (19 06/19 04 per DTC) in vwdtc.js; shown **raw**
  in the fault table's Details (record layout unpublished; never interpret it without a verified source).
- `js/rail.js`: rail pressure specified vs actual (PID 6D, else PID 23 + DID 121E with a scale sanity check).
- `js/backleak.js`: back-leak test helper (pure `assessBackLeak` + UI). Data in localStorage.
- `js/csvview.js`: CSV parser + `csvToSeries` for reviewing exported logs.
- `sw.js` + `manifest.webmanifest` + `icons/`: installable PWA, network-first offline cache.
  **When adding a file the page loads, add it to `SHELL` in sw.js and to the `cp` line in
  .github/workflows/pages.yml.** `tests/sw.test.mjs` fails if you forget. Bump `CACHE` when changing caching.
- `js/simulator.js`: fake adapter/ECU implementing the same transport interface. Answers the
  OBDb injection-deviation DIDs with cylinder 3 at +2.4.
- `js/version.js` + deploy stamp: pages.yml replaces `__BUILD__` in index.html's `<meta name="build">` with
  "<sha7> <UTC time>" and writes `version.json`. The app shows "Version …" under the title, and shows an
  update banner when version.json names a newer build (checked on load, every 30 min, on tab focus).
  Locally the page is unstamped → "Development build". Version is in debug bundles and self-test reports.
- `js/chart.js`: tiny canvas line chart with shared crosshair.
- `js/app.js`: UI wiring and state.

## Conventions
- No build step, no runtime dependencies (works offline in a garage). If adding a library,
  vendor it into `vendor/` rather than loading from a CDN.
- Pass the CAN header to `elm.send(cmd, timeout, header)` ('7DF' for OBD-II, '7E0' for the
  engine ECU). The switch happens inside one queue slot, so concurrent callers are safe.
- The adapter is initialised with `ATE0 ATL0 ATS1 ATH1 ATSP6`. All parsing assumes **headers
  on, spaces on, 11-bit CAN** (`7E8 06 41 0C ...`). Changing that breaks `parseElmLines`.
- Any feature that writes to the car (mode 04, UDS 0x2E/0x31, coding) needs an explicit
  confirm dialog. Read-only by default. The DID scanner only ever sends service 0x22.
- Reference data: OBDb repos (github.com/OBDb/<Make-Model>) hold crowd-sourced UDS DIDs per model,
  with real captures in `tests/test_cases/<year>/commands/`. Clone read-only to look things up.
- Never present a guess about a VW-specific DID or measuring value as fact. Mark unverified
  ones in `research/` and verify against a real ECU via the Terminal tab.
