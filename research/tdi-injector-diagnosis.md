# 1.6 TDI (EA288, 2014 Golf Mk7) injector diagnosis

The owner's car: **2014 Golf Mk7 1.6 TDI BlueMotion**. Engine family EA288, common-rail,
Bosch **EDC17C64** engine ECU is typical for this engine (◐ confirm via `22F187` / `22F189`
in the Terminal, or the ECU label).

## What matters on a diesel
- No mode 06 misfire counters, no fuel trims/lambda control. The petrol misfire tab doesn't apply.
- The key per-cylinder number is the **injection quantity deviation** (a.k.a. idle smoothness
  correction): at warm idle the ECU trims each injector so every cylinder contributes equally.
  The correction it needs tells you how far that injector is from nominal. ◐
- Read it **fully warm (80–90 °C coolant), at idle, no loads** (A/C off, lights off). ◐
- Guidance seen in the community: above about **+1.5 mg/stroke** is abnormal
  ([VAG-Coding](https://www.vag-coding.net/tutorials-information/vcds-checking-injector-values/)),
  others quote **±2.0 mg/stroke**. Treat these as rough guides, not a VW spec. Compare cylinders
  with each other. One cylinder clearly away from the rest is the strong signal. ◐
- A big deviation isn't always the injector: compression, a leaking injector seal, or rail-pressure
  instability can also skew it ([TDIClub thread](https://forums.tdiclub.com/index.php?threads/injection-amount-deviation.317345/)). ◐

## DIDs (UDS service 0x22, engine ECU 7E0 → 7E8)
Source: **OBDb** open vehicle-signal database by Clutch Engineering (Sidecar app),
<https://github.com/OBDb>, licensed **CC BY-SA 4.0**. Values are crowd-captured from real cars.

| DID | Meaning | Decode | Evidence |
|---|---|---|---|
| `10FF` | Injection quantity deviation, cyl 1 | s16 ÷ 100 | real captures: A3 2015, Leon 2012, Passat 2012–19, CC 2013, Tiguan 2018, Ateca 2017 |
| `1105` | … cyl 2 | s16 ÷ 100 | same set |
| `1100` | … cyl 3 | s16 ÷ 100 | same set |
| `1104` | … cyl 4 | s16 ÷ 100 | same set |
| `2046`–`2049` | Injection deviation cyl 1–4 (alternative) | s16 × 0.00036623 | listed, **untested** |
| `1139` | Mean injection quantity | s16 ÷ 100 | VW-Golf set, captures 2011–2020 |
| `121E` | Rail pressure regulator specified value | s16 × 100, unit undocumented | VW-Golf set |
| `121F` | High fuel pressure control deviation | s16 × 100, unit undocumented | VW-Golf set |

**? unverified for this car:** the captures are mostly from US cars, many petrol, and OBDb marks
2013–2014 Golf entries as "in testing". The DID order (cyl 1=10FF, 2=1105, 3=1100, 4=1104) is
odd but identical in every model, so it's probably right. If your ECU replies "request out of range",
run the scanner in the Per-cylinder tab around `1000`–`12FF`. Then use **Compare** between warm idle
and ~1500 rpm to find four values that behave like corrections.

Captured healthy-car values from OBDb's tests sit between about −1.5 and +0.3.

The app ships these as `profiles/golf-mk7-tdi.json` (**Load Golf Mk7 TDI profile** button).

## Cold running: hunting / unreliable high revs (owner's symptom)
Reported by the owner: **unreliable, high revs when the engine is cold**, which also makes the
"wait until warm" test impractical. The app's **Cold start test** captures this directly. ◐ Typical
causes on a common-rail TDI, roughly cheapest first:
1. **Glow plugs** (one dead plug: that cylinder misfires cold, the ECU's idle controller hunts).
   Check resistance (about ≤ 1 Ω is typical, open circuit = dead) or look for P0671–P0674 / P0670.
2. **Coolant temperature sensor (G62)** reading too cold → ECU holds a high idle and over-fuels.
   The app compares coolant vs intake air temperature after the car has sat (they should agree).
3. **An injector sticking or dribbling when cold**: one cylinder's quantity deviation is far out
   cold and (partly) recovers warm. Back-leak test cold and warm.
4. **EGR valve sticking** open cold, or an **air leak** after the MAF (hoses, intercooler pipes).
5. **Rail pressure slow to build / sagging** cold (high back-leak, weak pump): long cranking,
   actual below specified.

Note that idle corrections (quantity deviation) normally run larger when cold, so the cold test
looks for the **cylinder that differs from the others**, not absolute values. It also compares with
the latest hot test: bad cold but fine hot points at a glow plug / cold-sticking injector; bad in
both points at the injector itself.

## Rail pressure: specified vs actual
The ECU commands a rail pressure and the pressure-control valve/pump chase it. A leaking injector
(or a weak high-pressure pump) shows as **actual sagging below specified**, especially under load or
right after start. The app plots both: standard PID 6D if the ECU supports it, otherwise PID 23
(actual) against DID `121E` (specified, OBDb, raw × 100; the app assumes hPa → bar and warns if the
ratio looks wrong). `121F` ("high fuel pressure control deviation") is in the TDI profile too.

## Physical tests (no electronics)
- **Back-leak (return flow) test**: disconnect the injector return lines, fit graduated
  bottles, idle a set time. One injector returning much more than the others is worn. ◐
- **Cylinder cut-out by unplugging an injector**: crude. On common-rail it sets fault codes
  and isn't recommended without a scan tool.
- Compression test if one cylinder stays bad after the injector is ruled out.

## Fault codes to look for
P0201–P0204 (injector circuit), P0262/P0265/P0268/P0271 (injector circuit high),
P0263/P0266/P0269/P0272 (cylinder contribution/balance), P0087/P0088/P0089/P0093 (rail pressure / leak),
P2146/P2149 (injector group supply circuit). ◐

## After replacing an injector
New injectors come with an **IMA/quantity-adjustment code** printed on them that must be coded
into the ECU (VCDS/OBDeleven/ODIS). This app does **not** write to the ECU.

## Sources
- OBDb signal sets: <https://github.com/OBDb/Volkswagen-Golf>, <https://github.com/OBDb/Audi-A3>,
  <https://github.com/OBDb/Seat-Leon>, <https://github.com/OBDb/Volkswagen-Passat>, and the generic
  <https://github.com/OBDb/SAEJ1979> (used to cross-check the standard PID formulas; all matched).
- [VAG-Coding: Checking injector values](https://www.vag-coding.net/tutorials-information/vcds-checking-injector-values/)
- [TDIClub: Injection amount deviation](https://forums.tdiclub.com/index.php?threads/injection-amount-deviation.317345/)
- [Ross-Tech forum: 1.6 TDI CR injector quantity adaptation](https://forums.ross-tech.com/index.php?threads/30357/) (not readable from the cloud session)
