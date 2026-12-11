# Measuring-value profiles

`golf-mk7-tdi.json` is adapted from the [OBDb](https://github.com/OBDb) vehicle signal sets
(Volkswagen-Golf and sister VW Group models) by Clutch Engineering, licensed
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Changes: selected engine-ECU
signals and regrouped them per cylinder for the app's comparison view. This file is shared under
the same licence.

Profile format: `{ name, source, license, notes, entries: [{ did, name, type, count?, factor?, offset?, unit?, cyl?, group?, limit? }] }`.
`type` is one of `u8 s8 u16 s16 u32 s32 ascii hex`. Value = raw × factor + offset.
