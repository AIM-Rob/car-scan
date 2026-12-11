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
