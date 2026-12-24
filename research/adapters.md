# Adapters that work from a browser

| Type | Works? | How |
|---|---|---|
| USB ELM327 / OBDLink SX / EX (FTDI or CH340) | ✔ Chrome/Edge desktop | Web Serial. Baud usually 38400 (clones) or 115200 (OBDLink) |
| Bluetooth **LE** ELM327 (Vgate iCar Pro BLE, OBDLink CX, many "BLE 4.0" clones) | ◐ Chrome/Edge desktop & Android | Web Bluetooth, BLE UART service (FFF0/FFE0/18F0) |
| Classic Bluetooth (SPP) ELM327 | ✘ in browser | Browsers can't open SPP. On Windows it may appear as a COM port that Web Serial *can* open. Try USB mode with that port |
| Wi-Fi ELM327 (192.168.0.10:35000) | ✘ | Browsers can't open raw TCP sockets |
| iPhone/iPad | ✘ | Safari has neither Web Serial nor Web Bluetooth |

Recommendation for this job: an **OBDLink SX (USB)** or **OBDLink CX (BLE)**. Genuine STN chips
are much more reliable than v1.5 clones, especially for CAN monitoring and multi-frame replies.

## The owner's adapter: Veepeak OBDCheck BLE+
- Bluetooth LE (5.0), ELM327 v2.2-compatible ([Veepeak product page](https://veepeak.com/products/obdcheck-ble-plus)).
- GATT layout reported by community projects: service `FFF0`, notify `FFF1`, write `FFF2`
  ([ha-obd-ble](https://github.com/Jmann235/ha-obd-ble), [ha-elm327-ble](https://github.com/andrewgould/ha-elm327-ble)).
  `BleTransport` already includes `FFF0` and picks the notify + write pair. ? Confirm on first connect
  (Traffic log shows the init exchange).
- Use **Chrome on Android or a laptop** (not iPhone: no Web Bluetooth in Safari).
- The picker filters to OBD-looking devices (FFF0/FFE0/18F0 services or names like VEEPEAK/OBD/Vgate).
  "Show all devices" lists everything if it doesn't appear.

## Talking to modules other than the engine
For non-OBD modules (e.g. BCM 70E→778) the adapter must send ISO-TP flow control to the module's
request ID: `ATFCSH70E`, `ATFCSD300000`, `ATFCSM1`, plus `ATCRA778` to filter replies. The ELM327's
default flow-control rule only suits the 7E0/7E8 range. ? Confirm the Veepeak accepts ATFCSH; if it
answers `?`, long replies (coding strings) from other modules may be cut off.

## Bluetooth connection problems (first real-car report, Dec 2026)
The owner hit a generic error connecting the Veepeak over Bluetooth. Changes made in response:
- Step-by-step BLE log (Traffic log `⚙` lines: chosen device, GATT attempts, services/characteristics,
  chosen notify/write and write mode) and a plain-language help box naming the failed step.
- GATT connect retried (Android often fails the first attempt), service discovery retried.
- No `ATZ` over BLE (soft init); writes with response.
Most likely real-world causes, in order: adapter **paired in Android's Bluetooth settings** (the
dual-mode Veepeak then gets held over classic Bluetooth), another OBD app holding it, browser without
Web Bluetooth (iPhone Safari), Chrome lacking the Nearby devices permission. ? Confirm with the owner's
debug bundle.
