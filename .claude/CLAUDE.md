# Car Scan: project notes for Claude

Browser app that talks to a car through an ELM327-compatible OBD-II adapter and logs
live data, fault codes, per-cylinder misfire counters and raw CAN frames. Built to chase a
suspected **injector fault on the owner's VW Golf Mk7** (engine variant not yet confirmed;
see `research/golf-mk7-diagnostics.md`).

## Run / test
- `npm start` serves on http://localhost:8080 (Web Serial/Bluetooth need https or localhost).
- `npm test` runs the parser unit tests in `tests/` (node:test, no deps).
- Pick **Simulator** in the Adapter dropdown to exercise the whole UI without a car.
  The simulator fakes a 1.4 TSI with a weak cylinder 3 (P0303 + P0171, lean trims).
- Browser E2E: Playwright is pre-installed in cloud sessions. Drive the simulator and check
  the status bar shows a VIN, `#live-rate` > 0, and `#dtc-body` contains P0303.

## Layout
- `index.html`, `css/style.css`: single page, dark UI, tabs.
- `js/obd.js`: **pure** parsing (ELM lines → ISO-TP → mode 01/03/06/09). Keep it DOM-free; unit-test here.
- `js/elm327.js`: serialised command queue (waits for `>` prompt) + ATMA monitor mode.
- `js/transport.js`: Web Serial and Web Bluetooth (BLE UART) transports.
- `js/simulator.js`: fake adapter/ECU implementing the same transport interface.
- `js/chart.js`: tiny canvas line chart with shared crosshair.
- `js/app.js`: UI wiring and state.

## Conventions
- No build step, no runtime dependencies (works offline in a garage). If adding a library,
  vendor it into `vendor/` rather than loading from a CDN.
- The adapter is initialised with `ATE0 ATL0 ATS1 ATH1 ATSP6`. All parsing assumes **headers
  on, spaces on, 11-bit CAN** (`7E8 06 41 0C ...`). Changing that breaks `parseElmLines`.
- Any feature that writes to the car (mode 04, UDS 0x2E/0x31, coding) needs an explicit
  confirm dialog. Read-only by default.
- Never present a guess about a VW-specific DID or measuring value as fact. Mark unverified
  ones in `research/` and verify against a real ECU via the Terminal tab.
