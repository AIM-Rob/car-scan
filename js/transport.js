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
      while (this.port?.readable && !this.closing) {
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
    this.closing = true; // stop the read loop from taking a new reader, or port.close() fails and the port stays open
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (uuid) => (/^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.test(uuid) ? uuid.slice(4, 8).toUpperCase() : uuid);

export class BleTransport {
  /**
   * @param opts.showAll list every nearby device in the picker
   * @param opts.log     (text) => void, receives a line per setup step (shown in the Traffic log)
   */
  constructor({ showAll = false, log = () => {} } = {}) {
    this.showAll = showAll;
    this.log = log;
    this.stage = 'browser';
    this.label = 'Bluetooth LE';
    this._data = () => {};
    this._close = () => {};
    this.closing = false;
  }

  static supported() { return 'bluetooth' in navigator; }

  onData(cb) { this._data = cb; }
  onClose(cb) { this._close = cb; }

  async connect() {
    this.stage = 'browser';
    if (!navigator.bluetooth) throw Object.assign(new Error('Web Bluetooth is not available in this browser'), { name: 'NotSupportedError' });
    if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability())) {
      throw Object.assign(new Error('Bluetooth adapter not available (is Bluetooth switched on?)'), { name: 'NotFoundError' });
    }

    this.stage = 'choose';
    this.device = await navigator.bluetooth.requestDevice(bleRequestOptions(this.showAll));
    this.log(`Chosen device: "${this.device.name || 'unnamed'}"`);
    this.device.addEventListener('gattserverdisconnected', () => {
      this.log('Bluetooth link closed');
      if (!this.closing) this._close();
    });

    // Android often fails the first GATT connect ("Connection failed for unknown reason"): retry.
    this.stage = 'connect';
    let server;
    for (let attempt = 1; ; attempt++) {
      try {
        server = await this.device.gatt.connect();
        this.log(`GATT connected (attempt ${attempt})`);
        break;
      } catch (e) {
        this.log(`GATT connect attempt ${attempt} failed: ${e.name}: ${e.message}`);
        if (attempt >= 3) throw e;
        await sleep(600 * attempt);
      }
    }
    await sleep(300); // give Android a moment before service discovery

    this.stage = 'services';
    let services;
    for (let attempt = 1; ; attempt++) {
      try {
        if (!this.device.gatt.connected) server = await this.device.gatt.connect();
        services = await server.getPrimaryServices();
        break;
      } catch (e) {
        this.log(`Service discovery attempt ${attempt} failed: ${e.name}: ${e.message}`);
        if (attempt >= 2) throw e;
        await sleep(800);
      }
    }
    this.log(`Services: ${services.map((x) => short(x.uuid)).join(', ') || 'none'}`);

    // Prefer the common ELM327 BLE layouts by UUID (Veepeak: FFF0 with FFF1 notify / FFF2 write),
    // then fall back to the first service with a notify + write pair.
    const PREFER = [['fff0', 'fff1', 'fff2'], ['ffe0', 'ffe1', 'ffe1'], ['18f0', '2af0', '2af1']];
    const pairs = [];
    for (const svc of services) {
      let chars;
      try { chars = await svc.getCharacteristics(); } catch (e) { this.log(`  ${short(svc.uuid)}: can't list characteristics (${e.message})`); continue; }
      const desc = chars.map((c) => `${short(c.uuid)}[${['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((p) => c.properties[p]).join(',')}]`);
      this.log(`  ${short(svc.uuid)}: ${desc.join(' ')}`);
      const pref = PREFER.find(([s]) => short(svc.uuid).toLowerCase() === s);
      const byId = (id) => chars.find((c) => short(c.uuid).toLowerCase() === id);
      const notify = (pref && byId(pref[1])) || chars.find((c) => c.properties.notify || c.properties.indicate);
      const write = (pref && byId(pref[2])) || chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (notify && write && (notify.properties.notify || notify.properties.indicate) && (write.properties.write || write.properties.writeWithoutResponse)) {
        pairs.push({ notify, write, preferred: !!pref });
      }
    }
    const pick = pairs.find((p) => p.preferred) ?? pairs[0];
    if (!pick) {
      throw new Error(`"${this.device.name || 'This device'}" has no ELM327-style serial service. It may be locked to its own app (e.g. OBDeleven, Carly) or not be an OBD adapter.`);
    }
    this.notifyChar = pick.notify;
    this.writeChar = pick.write;
    // Write WITH response when supported: some adapters silently drop "without response" writes.
    this.withResponse = !!this.writeChar.properties.write;
    this.log(`Using notify ${short(this.notifyChar.uuid)}, write ${short(this.writeChar.uuid)} (${this.withResponse ? 'with' : 'without'} response)`);

    this.stage = 'notify';
    this.label = `Bluetooth LE (${this.device.name || 'adapter'})`;
    const decoder = new TextDecoder();
    this.notifyChar.addEventListener('characteristicvaluechanged', (e) => {
      this._data(decoder.decode(e.target.value, { stream: true }));
    });
    await this.notifyChar.startNotifications();
    this.log('Notifications started');
    this.stage = 'init';
  }

  async write(text) {
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      try {
        await this._writeChunk(chunk);
      } catch (e) {
        // Switch write mode once if the adapter rejects this one.
        const canSwitch = this.withResponse ? this.writeChar.properties.writeWithoutResponse : this.writeChar.properties.write;
        if (!canSwitch) throw e;
        this.withResponse = !this.withResponse;
        this.log(`Write failed (${e.message}); switching to write ${this.withResponse ? 'with' : 'without'} response`);
        await this._writeChunk(chunk);
      }
    }
  }

  _writeChunk(chunk) {
    return this.withResponse ? this.writeChar.writeValueWithResponse(chunk) : this.writeChar.writeValueWithoutResponse(chunk);
  }

  async disconnect() {
    this.closing = true;
    try { await this.notifyChar?.stopNotifications(); } catch {}
    try { this.device?.gatt?.disconnect(); } catch {}
  }
}
