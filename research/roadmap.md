# Roadmap ideas

- [ ] Confirm the car's engine code; tailor presets (TDI preset with rail pressure, no misfire tab).
- [ ] Freeze-frame (mode 02) for each stored DTC: shows conditions when the fault set.
- [ ] UDS measuring values from the engine ECU (service 0x22 on 7E0) once real DIDs are verified.
- [ ] STN-specific fast monitor (`STMA`) when an OBDLink is detected (`STI`).
- [ ] Session save/load (IndexedDB) so logs survive a page refresh; compare before/after repair.
- [ ] Swap the canvas chart for vendored uPlot if logs get long (>100k points).
- [ ] PWA manifest + service worker for offline use in the garage.
- [ ] Mode 06 full dump (all MIDs) for catalyst/O2 monitor results.
