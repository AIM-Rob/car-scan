# Car Scan: OBD-II & CAN logger for the Golf Mk7

A browser app for chasing a suspected **injector fault**. Plug an ELM327-compatible adapter into the
OBD port, open the page in Chrome or Edge, and you get:

- **Mark symptom now**: a big button during Live data logging and the cold start test. Tap it when the revs
  go high; markers appear on the charts, in CSV exports (reopened files show them too) and in the report,
  with what the revs, rail pressure and each cylinder's correction were doing at that moment.
- **Self-test** (first thing with a new adapter): about 20 s, read-only. Checks the adapter, battery voltage,
  protocol, reply format and speed, the engine ECU's VW diagnostics, which per-cylinder injector values answer,
  rail pressure, VW fault memory and other modules, then says which features will work. **Copy report** to
  share it, or **Download debug bundle** (report, settings, saved results, traffic log).
- **Replay a recorded session** (Adapter menu): feed a debug bundle or traffic-log CSV back through the app
  to reproduce a real-car problem without the car.
- **Diagnose**: two guided tests.
  - **Cold start test**, from a cold engine: checks the coolant sensor against air temperature, times
    the crank, then logs revs, per-cylinder deviation and rail pressure while it warms. Measures cold
    **idle hunting** and high idle, and spots a cylinder that misbehaves only when cold.
  - **Hot test**, at warm idle: one button runs a guided injector check. It reads codes and freeze
  frame, waits for a warm steady idle, samples each cylinder's injection quantity deviation and the
  rail pressure, folds in your latest back-leak test, and gives a verdict per cylinder ("Injector 3 is
  the likely suspect…") with next steps. Printable report, history of past checks, and
  **Clear codes & re-check**, which shows whether a fault comes straight back (still active).
  Cold and hot reports cross-reference each other.

- **Live data** logging with charts and CSV export, plus **Open CSV** to review any exported log later
  (no car needed). Diesel mode adds a **rail pressure specified vs actual** chart. One-click *Injector preset*: RPM, load,
  fuel trims, lambda, MAF, rail pressure, timing. Batched requests give ~6× faster sampling.
- **Fault codes**: stored, pending and permanent, from every responding ECU, with descriptions for
  injector/misfire/fuelling codes, plus the **freeze frame** (engine conditions when the fault set).
  **Clear & re-check** saves a snapshot first, then reports which codes came back. Clear history is kept.
  **VW fault memory (all modules)**: a VCDS-style scan of every module's own fault list (e.g. `P0269 00`,
  active vs intermittent, manufacturer codes), with clear & re-check per module or all at once.
  **Details** shows each code's extended data and snapshot record as raw bytes (VW's layout isn't published).
- **Per-cylinder (measuring values)**: reads VW engine-ECU data over UDS. Includes a ready-made
  **Golf Mk7 TDI profile** (injection quantity deviation per cylinder, from the open OBDb database),
  a side-by-side cylinder comparison that flags outliers, CSV logging, and a DID scanner/change finder.
  Also a **back-leak test helper**: type in each injector's return volume and it flags the odd one out.
- **Misfires (petrol)**: per-cylinder misfire counters from the ECU's own monitor (mode 06),
  a plain-language assessment, and a guided coil-swap test procedure.
- **Modules & coding backup** (read-only): lists the control modules that answer (name, part number,
  software/hardware versions, serial) with their long coding. Save a dated backup before coding with
  OBDeleven/VCDS/Carista, then scan again and **Compare** to see exactly which coding bytes changed.
  Car Scan itself never writes coding or adaptations.
- **CAN monitor**: raw frame capture (`ATMA`) with per-ID rates, changed-byte highlighting and CSV export.
- **Terminal** for raw AT / OBD / UDS commands, and a **traffic log** of every frame sent/received.
- **Simulator**: try everything without a car.

**Installable & offline:** in Chrome/Edge use *Install app* (or the browser's install menu). Once loaded it
works without signal. On Android it lays out for the phone screen.

## Quick start
```bash
npm start            # → http://localhost:8080  (no install needed, Node 18+)
npm test             # parser unit tests
```
### Hosting on GitHub Pages
`.github/workflows/pages.yml` runs the tests and publishes `index.html`, `css/` and `js/` on every push to `main`.
One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
The site appears at `https://<user>.github.io/car-scan/`. Pages on a private repo needs GitHub Pro (or make the repo public).

Or any static server on `localhost`/`https`. Web Serial & Web Bluetooth refuse plain `http://` on other hosts.

1. Ignition on (engine running for live data).
2. Choose *USB* or *Bluetooth LE*, click **Connect**, pick the adapter.
3. Live data → **Injector preset** → **Start logging**.

See [research/adapters.md](research/adapters.md) for which adapters work, and
[research/golf-mk7-diagnostics.md](research/golf-mk7-diagnostics.md) for how to read the results.

## Safety
Read-only except *Clear codes* and whatever you type in the Terminal. Don't use the app while
driving. Have a passenger, or log while parked.

## Credits
Candidate VW measuring-value DIDs in `profiles/golf-mk7-tdi.json` are adapted from
[OBDb](https://github.com/OBDb) (CC BY-SA 4.0).
