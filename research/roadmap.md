# Roadmap ideas

- [x] Engine confirmed: 2014 1.6 TDI. Diesel preset + engine selector added.
- [x] Per-cylinder measuring values (UDS 0x22) with OBDb candidate DIDs + DID scanner.
- [ ] Confirm the OBDb injection-deviation DIDs on the real car; drop the '?' units once confirmed.
- [ ] PID 6D (commanded vs actual rail pressure) if the ECU supports it.
- [ ] Import OBDb signalset JSON directly (any model) as a profile.
- [ ] Freeze-frame (mode 02) for each stored DTC: shows conditions when the fault set.
- [ ] STN-specific fast monitor (`STMA`) when an OBDLink is detected (`STI`).
- [ ] Session save/load (IndexedDB) so logs survive a page refresh; compare before/after repair.
- [ ] Swap the canvas chart for vendored uPlot if logs get long (>100k points).
- [ ] PWA manifest + service worker for offline use in the garage.
- [ ] Mode 06 full dump (all MIDs) for catalyst/O2 monitor results.
