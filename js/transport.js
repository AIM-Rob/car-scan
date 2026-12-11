// Byte transports for ELM327-compatible adapters.
// Each transport exposes: connect(), write(string), onData(cb), onClose(cb), disconnect(), label.

export class SerialTransport {
  constructor(baudRate = 38400) {
    this.baudRate = baudRate;
    this.label = `USB serial @ ${baudRate}`;
    this._data = () => {};
    this._close = () => {};
  }

  static supported() { return 'serial' in navigator; }

  onData(cb) { this._data = cb; }
  onClose(cb) { this._close = cb; }

  async connect() {
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: this.baudRate });
    this.writer = this.port.writable.getWriter();
    this._readLoop();
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    try {
      while (this.port?.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            this._data(decoder.decode(value, { stream: true }));
          }
        } finally {
          this.reader.releaseLock();
        }
      }
    } catch (e) {
      console.warn('Serial read ended', e);
    }
    this._close();
  }

  async write(text) {
    await this.writer.write(new TextEncoder().encode(text));
  }

  async disconnect() {
    try { await this.reader?.cancel(); } catch {}
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port?.close(); } catch {}
    this.port = null;
  }
}

// Common BLE UART layouts used by ELM327 clones and branded adapters.
const BLE_SERVICES = [
  0xfff0, 0xffe0, 0x18f0, 0xae30,
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Vgate iCar Pro
  '0000fff0-0000-1000-8000-00805f9b34fb',
];

// Names BLE OBD adapters commonly advertise (Veepeak OBDCheck BLE/BLE+, Vgate iCar, OBDLink CX, clones).
const BLE_NAME_PREFIXES = ['VEEPEAK', 'Veepeak', 'OBD', 'Obd', 'obd', 'IOS-Vlink', 'vLinker', 'Vgate', 'V-LINK', 'OBDLink', 'ELM', 'Android-Vlink', 'KONNWEI', 'Carista'];

/** Options for navigator.bluetooth.requestDevice. With showAll, every nearby device is listed. */
export function bleRequestOptions(showAll = false) {
  if (showAll) return { acceptAllDevices: true, optionalServices: BLE_SERVICES };
  return {
    filters: [
      ...BLE_SERVICES.map((svc) => ({ services: [svc] })),
      ...BLE_NAME_PREFIXES.map((namePrefix) => ({ namePrefix })),
    ],
    optionalServices: BLE_SERVICES,
  };
}

export class BleTransport {
  constructor({ showAll = false } = {}) {
    this.showAll = showAll;
    this.label = 'Bluetooth LE';
    this._data = () => {};
    this._close = () => {};
  }

  static supported() { return 'bluetooth' in navigator; }

  onData(cb) { this._data = cb; }
  onClose(cb) { this._close = cb; }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice(bleRequestOptions(this.showAll));
    this.device.addEventListener('gattserverdisconnected', () => this._close());
    const server = await this.device.gatt.connect();
    const services = await server.getPrimaryServices();
    for (const svc of services) {
      let chars;
      try { chars = await svc.getCharacteristics(); } catch { continue; }
      const notify = chars.find((c) => c.properties.notify || c.properties.indicate);
      const write = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (notify && write) {
        this.notifyChar = notify;
        this.writeChar = write;
        break;
      }
    }
    if (!this.notifyChar) {
      throw new Error(`"${this.device.name || 'This device'}" has no ELM327-style serial service. It may be locked to its own app (e.g. OBDeleven, Carly) or not be an OBD adapter.`);
    }
    this.label = `Bluetooth LE (${this.device.name || 'adapter'})`;
    const decoder = new TextDecoder();
    this.notifyChar.addEventListener('characteristicvaluechanged', (e) => {
      this._data(decoder.decode(e.target.value, { stream: true }));
    });
    await this.notifyChar.startNotifications();
  }

  async write(text) {
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      if (this.writeChar.properties.writeWithoutResponse) await this.writeChar.writeValueWithoutResponse(chunk);
      else await this.writeChar.writeValueWithResponse(chunk);
    }
  }

  async disconnect() {
    try { this.device?.gatt?.disconnect(); } catch {}
  }
}
