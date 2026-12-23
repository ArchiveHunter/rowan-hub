'use strict';

// Bluetooth LE advertisements for plugins, from two kinds of source:
//  - this machine's own adapter, through BlueZ (bluetoothd) on D-Bus
//  - Rowan BLE Bridges (ESP32, firmware/ble-bridge) on the network, for sensors out of range
// Plugins subscribe by MAC and get { mac, rssi, mfr: { companyId: Buffer }, svc: { uuid: Buffer }, source }.
// Configured from config.yaml `bluetooth: { local: true, bridges: [host, …] }` (Settings → Integrations).

const net = require('net');

const BRIDGE_PORT = 8077;
const WATCHDOG_MS = 30 * 1000;
const BRIDGE_SILENT_MS = 45 * 1000; // bridges say hello every 15 s
const MAX_LINE = 64 * 1024;

const subscribers = new Map(); // MAC → Set<fn>
let settings = { local: true, bridges: [] };
let localSource = null;
const bridgeSources = new Map(); // host → BridgeSource

function normaliseMac(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return null;
  return hex.match(/../g).join(':');
}

function uuid16(n) {
  return `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
}

function dispatch(advert) {
  const fns = subscribers.get(advert.mac);
  if (!fns) return;
  for (const fn of fns) {
    try { fn(advert); } catch (e) { console.warn(`[Bluetooth] Handler for ${advert.mac} failed: ${e.message}`); }
  }
}

// Raw advertising payload (AD structures) → manufacturer and service data
function parsePayload(buf) {
  const mfr = {}, svc = {};
  let name = null;
  for (let i = 0; i + 1 < buf.length;) {
    const len = buf[i];
    if (len === 0 || i + 1 + len > buf.length) break;
    const type = buf[i + 1];
    const data = buf.subarray(i + 2, i + 1 + len);
    if (type === 0xff && data.length >= 2) mfr[data.readUInt16LE(0)] = data.subarray(2);
    else if (type === 0x16 && data.length >= 2) svc[uuid16(data.readUInt16LE(0))] = data.subarray(2);
    else if (type === 0x20 && data.length >= 4) svc[`${data.readUInt32LE(0).toString(16).padStart(8, '0')}-0000-1000-8000-00805f9b34fb`] = data.subarray(4);
    else if (type === 0x21 && data.length >= 16) {
      const h = Buffer.from(data.subarray(0, 16)).reverse().toString('hex');
      svc[`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`] = data.subarray(16);
    } else if (type === 0x09 || (type === 0x08 && !name)) name = data.toString('utf8');
    i += len + 1;
  }
  return { mfr, svc, name };
}

// ── This machine's adapter (BlueZ) ────────────────────────────────────────────

class LocalSource {
  constructor() {
    this.bus = null;
    this.adapterPath = null;
    this.state = 'starting';
    this.error = null;
    this._timer = setInterval(() => this._ensure(), WATCHDOG_MS);
    this._ensure();
  }

  async _ensure() {
    try {
      if (!this.bus) await this._connect();
      const obj = await this.bus.getProxyObject('org.bluez', this.adapterPath);
      const discovering = await obj.getInterface('org.freedesktop.DBus.Properties').Get('org.bluez.Adapter1', 'Discovering');
      if (!discovering.value) await this._startDiscovery();
      if (this.state !== 'listening') console.log(`[Bluetooth] Listening on ${this.adapterPath.split('/').pop()}`);
      this.state = 'listening';
      this.error = null;
    } catch (e) {
      // bluetoothd missing, adapter unplugged, or D-Bus restarted — try again next tick
      const msg = e.text || e.message;
      if (this.state !== 'unavailable') console.warn(`[Bluetooth] This machine's Bluetooth is unavailable (${msg}) — is BlueZ installed and running? Retrying every 30s`);
      this.state = 'unavailable';
      this.error = msg;
      this._dropBus();
    }
  }

  async _connect() {
    let dbus;
    try { dbus = require('@jellybrick/dbus-next'); } catch { throw new Error('D-Bus library not installed'); }
    this.dbus = dbus;
    const bus = dbus.systemBus();
    bus.on('error', () => { if (this.bus === bus) this._dropBus(); });
    this.bus = bus;

    const root = await bus.getProxyObject('org.bluez', '/');
    const objects = await root.getInterface('org.freedesktop.DBus.ObjectManager').GetManagedObjects();
    this.adapterPath = Object.keys(objects).find(p => objects[p]['org.bluez.Adapter1']);
    if (!this.adapterPath) throw new Error('no Bluetooth adapter found');

    const addMatch = rule => bus.call(new dbus.Message({
      destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus', member: 'AddMatch', signature: 's', body: [rule],
    }));
    await addMatch(`type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path_namespace='${this.adapterPath}'`);
    await addMatch("type='signal',sender='org.bluez',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'");
    bus.on('message', msg => this._onMessage(msg));
    await this._startDiscovery();
  }

  async _startDiscovery() {
    const obj = await this.bus.getProxyObject('org.bluez', this.adapterPath);
    const adapter = obj.getInterface('org.bluez.Adapter1');
    // DuplicateData: report every advertisement, not just the first from each device
    await adapter.SetDiscoveryFilter({
      Transport: new this.dbus.Variant('s', 'le'),
      DuplicateData: new this.dbus.Variant('b', true),
    });
    await adapter.StartDiscovery().catch(e => {
      if (!/InProgress/.test(e.type || '')) throw e;
    });
  }

  _onMessage(msg) {
    let path, props;
    if (msg.member === 'PropertiesChanged' && msg.body[0] === 'org.bluez.Device1') {
      path = msg.path; props = msg.body[1];
    } else if (msg.member === 'InterfacesAdded' && msg.body[1]['org.bluez.Device1']) {
      path = msg.body[0]; props = msg.body[1]['org.bluez.Device1'];
    } else {
      return;
    }
    // /org/bluez/hci0/dev_C5_85_C5_46_62_67 → C5:85:C5:46:62:67
    const mac = path.split('/').pop().replace(/^dev_/, '').replace(/_/g, ':');
    if (!subscribers.has(mac)) return;
    if (!props.ManufacturerData && !props.ServiceData) return; // RSSI-only update

    const mfr = {}, svc = {};
    for (const [k, v] of Object.entries(props.ManufacturerData?.value || {})) mfr[Number(k)] = Buffer.from(v.value);
    for (const [k, v] of Object.entries(props.ServiceData?.value || {})) svc[k.toLowerCase()] = Buffer.from(v.value);
    dispatch({ mac, rssi: props.RSSI?.value ?? null, mfr, svc, source: 'this machine' });
  }

  _dropBus() {
    const bus = this.bus;
    this.bus = null;
    this.adapterPath = null;
    if (bus) try { bus.disconnect(); } catch {}
  }

  stop() {
    clearInterval(this._timer);
    this._dropBus(); // bluetoothd stops our discovery when the connection closes
  }
}

// ── Rowan BLE Bridge (ESP32) — newline-delimited JSON over TCP ────────────────

class BridgeSource {
  constructor(host) {
    this.host = host;
    this.connected = false;
    this.name = null;
    this.version = null;
    this.lastData = null;
    this.error = null;
    this._socket = null;
    this._retryMs = 5000;
    this._stopped = false;
    this._timer = setInterval(() => this._watchdog(), 15000);
    this._connect();
  }

  _connect() {
    if (this._stopped) return;
    const socket = net.connect({ host: this.host, port: BRIDGE_PORT });
    this._socket = socket;
    let buf = '';
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 30000);
    socket.setTimeout(10000, () => socket.destroy(new Error('connection timed out')));

    socket.on('connect', () => {
      socket.setTimeout(0);
      this.connected = true;
      this.error = null;
      this.lastData = Date.now();
      this._retryMs = 5000;
    });
    socket.on('data', chunk => {
      this.lastData = Date.now();
      buf += chunk;
      if (buf.length > MAX_LINE) { buf = ''; return; }
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        this._onLine(line);
      }
    });
    socket.on('error', e => { this.error = e.code || e.message; });
    socket.on('close', () => {
      if (this._socket !== socket) return;
      if (this.connected) console.warn(`[Bluetooth] Lost bridge ${this.name || this.host}${this.error ? ` (${this.error})` : ''} — reconnecting`);
      else if (this._retryMs === 5000) console.warn(`[Bluetooth] Can't reach bridge ${this.host}${this.error ? ` (${this.error})` : ''} — retrying`);
      this.connected = false;
      this._socket = null;
      if (this._stopped) return;
      setTimeout(() => this._connect(), this._retryMs);
      this._retryMs = Math.min(this._retryMs * 2, 60000);
    });
  }

  _onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.hello) {
      const first = !this.name;
      this.name = String(msg.name || '').slice(0, 60) || null;
      this.version = String(msg.version || '').slice(0, 20) || null;
      if (first) console.log(`[Bluetooth] Connected to bridge "${this.name}" at ${this.host} (firmware ${this.version})`);
      return;
    }
    const mac = normaliseMac(msg.mac);
    if (!mac || !subscribers.has(mac) || typeof msg.adv !== 'string' || !/^([0-9a-f]{2})*$/i.test(msg.adv)) return;
    const { mfr, svc } = parsePayload(Buffer.from(msg.adv, 'hex'));
    dispatch({ mac, rssi: Number.isFinite(msg.rssi) ? msg.rssi : null, mfr, svc, source: `bridge ${this.name || this.host}` });
  }

  // A bridge that lost power mid-connection never closes the socket — notice the silence
  _watchdog() {
    if (this.connected && Date.now() - this.lastData > BRIDGE_SILENT_MS && this._socket) {
      this._socket.destroy(new Error('stopped answering'));
    }
  }

  stop() {
    this._stopped = true;
    clearInterval(this._timer);
    if (this._socket) this._socket.destroy();
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

function applySources() {
  // This machine's adapter only scans while a device needs it
  const wantLocal = settings.local !== false && subscribers.size > 0;
  if (wantLocal && !localSource) localSource = new LocalSource();
  if (!wantLocal && localSource) { localSource.stop(); localSource = null; }

  const hosts = new Set(settings.bridges);
  for (const [host, src] of bridgeSources) {
    if (!hosts.has(host)) { src.stop(); bridgeSources.delete(host); }
  }
  for (const host of hosts) {
    if (!bridgeSources.has(host)) bridgeSources.set(host, new BridgeSource(host));
  }
}

function parseBridges(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,]+/);
  return [...new Set(list.map(h => String(h).trim()).filter(Boolean))];
}

// Hostname or IPv4 — no ports, paths or URLs
function isValidHost(h) {
  return net.isIP(h) === 4 || /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(h);
}

function configure(cfg = {}) {
  settings = { local: cfg.local !== false, bridges: parseBridges(cfg.bridges).filter(isValidHost) };
  applySources();
}

function subscribe(mac, fn) {
  const key = normaliseMac(mac);
  if (!key) throw new Error('Needs a Bluetooth MAC address, like C5:85:C5:46:62:67');
  if (!subscribers.has(key)) subscribers.set(key, new Set());
  subscribers.get(key).add(fn);
  applySources();
  return () => {
    const set = subscribers.get(key);
    if (!set) return;
    set.delete(fn);
    if (!set.size) subscribers.delete(key);
    applySources();
  };
}

function status() {
  return {
    local: {
      enabled: settings.local !== false,
      state: localSource ? localSource.state : (settings.local === false ? 'off' : 'idle'),
      error: localSource ? localSource.error : null,
    },
    bridges: settings.bridges.map(host => {
      const s = bridgeSources.get(host);
      return {
        host,
        connected: !!s?.connected,
        name: s?.name || null,
        version: s?.version || null,
        error: s && !s.connected ? s.error : null,
      };
    }),
  };
}

module.exports = { configure, subscribe, status, parsePayload, parseBridges, isValidHost, normaliseMac, BRIDGE_PORT };
