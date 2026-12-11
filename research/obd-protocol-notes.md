# OBD / ELM327 protocol notes

## Adapter init used by the app
`ATZ` reset · `ATE0` echo off · `ATL0` no linefeeds · `ATS1` spaces · `ATH1` show CAN IDs ·
`ATAT1` adaptive timing · `ATSP6` ISO 15765-4 CAN 11-bit 500 kbaud (Mk7) · `ATCAF1` auto-format.
Every reply ends with the `>` prompt; the queue in `elm327.js` waits for it.

## Addressing (11-bit) ◐
- Functional request `7DF` → all emissions ECUs answer.
- Engine ECU: request `7E0`, response `7E8`. Gearbox: `7E1` / `7E9`.
- `ATSH7E0` switches to physical addressing (needed for UDS 0x22). The app sends `ATSH7DF`
  back before its own operations if the terminal changed it.

## ISO-TP (ISO 15765-2) with headers on ◐
First data byte is the PCI:
- `0L` single frame, L = length. `7E8 04 41 0C 1A F8`
- `1L LL` first frame, 12-bit length, then 6 data bytes.
- `2N` consecutive frame, N = sequence 1..F,0.., 7 data bytes.
Padding (AA/55/00) is dropped by length. Implemented in `assembleIsoTp`.

## Mode 01 multi-PID
CAN ECUs accept up to 6 PIDs in one request (`010C06070534...`). Reply is
`41 PID data PID data...`. You need each PID's byte length to walk it (`bytes` in `PIDS`).
Roughly 6× faster logging. The app falls back to one PID per request if the ECU refuses.

## Mode 06 (on-board monitor results) on CAN ◐
Request `06 MID`. Reply `46` then repeated 9-byte records:
`MID TID UASID VAL_hi VAL_lo MIN_hi MIN_lo MAX_hi MAX_lo`.
Misfire MIDs: `A1` all cylinders, `A2`… `AD` cylinders 1–12.
TIDs: `0B` EWMA misfire count (last 10 driving cycles), `0C` misfire count (last/current cycle).
UASID `24` = counts. Counters reset on clearing codes (mode 04).

## DTC format
Mode 03/07/0A on CAN: `43 NN` then 2 bytes per code. Top 2 bits → P/C/B/U, then 2+4+8 bits.
`03 03` = P0303, `C1 00` = U0100.

## CAN monitor
`ATCAF0` (raw 8 bytes incl. PCI) + `ATCRA xxx` (receive filter) + `ATMA`. Any byte sent stops
it (reply `STOPPED`, then `>`). Cheap clones overflow (`BUFFER FULL`) on busy buses.
