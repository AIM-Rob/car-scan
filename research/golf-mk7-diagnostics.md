# Golf Mk7 (MQB, 2013–2020) injector diagnostics

> **The car is a 2014 1.6 TDI BlueMotion (diesel).** See [tdi-injector-diagnosis.md](tdi-injector-diagnosis.md) first. The petrol sections below are kept for reference.

## First: which engine?
Find it from the VIN (status bar after connecting), the V5C/registration doc, or the engine code
sticker. It changes what you can measure. ◐

| Family | Examples | Fuel system | Notes |
|---|---|---|---|
| EA211 TSI | 1.0 (3-cyl), 1.2, 1.4, 1.5 TSI/evo | Direct injection | 1.0 is 3 cylinders, so the "Cyl 4" bar stays empty |
| EA888 Gen3 TSI | 1.8 / 2.0 TSI (GTI, R) | Direct + port injection on many variants | Port injectors mostly used at light load. A misfire only at idle vs only under load can point at one set |
| EA288 TDI | 1.6 / 2.0 TDI | Common-rail diesel | **No mode 06 misfire counters.** Injector health = VW "injector quantity deviation" measuring values (VCDS/OBDeleven) |

## What generic OBD-II (this app) can see ◐
- Stored / pending / permanent DTCs from emissions ECUs (P0201–P0204 injector circuit,
  P0261–P0272 injector low/high/balance, P0300–P0304 misfires, P0171/P0172 trims, P0087/P0088 rail pressure).
- Live PIDs: fuel trims, lambda, MAF, rail pressure (PID 23), RPM, load, temps.
- **Mode 06 misfire counters per cylinder** (MIDs A1–A5): petrol only, the best single
  indicator of *which* cylinder is unhappy.

## What it can't see (needs VW-specific tools or UDS)
- Per-cylinder injector timing/quantity corrections, misfire-by-cylinder *live* measuring blocks,
  injector cut-out tests, adaptations. These sit behind VW measuring values (UDS service 0x22
  on the engine ECU, request ID 7E0 / response 7E8). The app's **Per-cylinder** tab reads them.
  Candidate DIDs come from the open OBDb database (see tdi-injector-diagnosis.md), and there's
  a DID scanner for anything not listed.
- Standard ISO 14229 identifiers that do work: `22F190` VIN, `22F187` spare part number,
  `22F189` software version. ◐
- Internal powertrain CAN broadcast: the OBD socket sits behind the **gateway (J533)**, so
  sniffing (ATMA) shows only diagnostic traffic. ◐ Tapping the powertrain CAN directly
  needs physical access to the bus wiring. Not recommended for this job.

## Telling injector from coil/plug/compression ◐
1. Read misfire counters. One cylinder far above the others = per-cylinder fault.
2. **Swap the coil** of that cylinder with a neighbour. Clear codes, warm up, re-read.
   - Misfire moves → coil (very common on these engines).
   - Stays → swap/inspect spark plug.
   - Still stays → injector or mechanical (compression/leak-down test). On DI engines,
     carbon on intake valves can also cause single-cylinder misfires, especially EA888.
3. Fuel trims (STFT + LTFT at warm idle and 2500 rpm):
   - > +10 %: lean. Blocked/under-delivering injector, low rail pressure, vacuum/PCV leak
     (EA888 PCV diaphragm failures are a known lean cause).
   - < −10 %: rich. Leaking/dribbling injector (also look for fuel-diluted oil, rough cold start).
4. Injector **circuit** codes (P0201–P0204, P026x low/high) → check connector and wiring
   first; the ECU sees an electrical fault, not a fuelling one.
5. Rail pressure (PID 23) should track the ECU's demand; a sag under load with lean trims
   points at the high-pressure pump/fuel supply rather than one injector.

## Data to capture for a mechanic
- CSV from Live data (Injector preset): cold start to warm idle, then 2500 rpm hold.
- Screenshot of Fault codes and Misfires tabs *before* clearing anything.
- Traffic log export if anything looks odd (it has every raw frame).
