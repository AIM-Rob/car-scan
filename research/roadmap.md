# Roadmap ideas

- [x] Guided Diagnose tab + diagnosis engine (codes, deviation, rail, back-leak → per-cylinder verdict).
- [x] Clear & re-check with snapshot + clear history.
- [x] Cold start test (owner's cold hunting symptom) + hot test, cross-referenced.
- [x] Read-only module list + coding backup/compare (no coding writes, by design).
- [x] VW fault memory via UDS 0x19 for all modules (manufacturer codes + status), clear via 0x14 with re-check.
- [x] Adapter robustness: echo, retries, unsolicited reset, stall detection, spaces/headers-off replies.
- [x] First-connection self-test + shareable report, debug bundle, replay of recorded sessions.
- [x] VW extended data / snapshot per code (0x19 06/04), shown raw.
- [x] Symptom markers in Live data and the cold start test.
- [ ] **Waiting on the owner's first real-car self-test / debug bundle** (Veepeak BLE+) before further work:
      confirm injector DIDs, 121E scaling, ATFCSH support, BLE timing; then tune thresholds on real data.

- [x] Engine confirmed: 2014 1.6 TDI. Diesel preset + engine selector added.
- [x] Per-cylinder measuring values (UDS 0x22) with OBDb candidate DIDs + DID scanner.
- [ ] Confirm the OBDb injection-deviation DIDs on the real car; drop the '?' units once confirmed.
- [x] Rail pressure specified vs actual (PID 6D, fallback PID 23 + DID 121E).
- [x] Freeze frame (mode 02) for the first stored DTC.
- [x] Back-leak test helper.
- [x] PWA (install + offline) and phone layout.
- [x] Open exported CSVs for review.
- [ ] Confirm the 121E scaling on the real car (the app warns if specified/actual ratio looks off).
- [ ] Import OBDb signalset JSON directly (any model) as a profile.
- [ ] STN-specific fast monitor (`STMA`) when an OBDLink is detected (`STI`).
- [ ] Session save/load (IndexedDB) so logs survive a page refresh; compare before/after repair.
- [ ] Swap the canvas chart for vendored uPlot if logs get long (>100k points).
- [ ] Mode 06 full dump (all MIDs) for catalyst/O2 monitor results.
