'use strict';

// SwitchBot thermometer/hygrometers (Meter, Meter Plus, Indoor/Outdoor) over Bluetooth LE.
// They broadcast their readings to anyone listening, so there's no pairing, account or
// SwitchBot hub — core/ble.js hears them through this machine's Bluetooth or a Rowan BLE Bridge.

const { EventEmitter } = require('events');
const ble = require('../../core/ble');

const SWITCHBOT_COMPANY_ID = 0x0969;
const SERVICE_UUID = '0000fd3d-0000-1000-8000-00805f9b34fb';
// Service-data model byte: T = Meter, i = Meter Plus, w = Indoor/Outdoor
const MODELS = { 0x54: 'Meter', 0x69: 'Meter Plus', 0x77: 'Indoor/Outdoor Thermo-Hygrometer' };

const HEARTBEAT_MS = 30 * 1000; // re-report unchanged readings so the device doesn't go offline

// Decode one advertisement. Meter Plus and Indoor/Outdoor put the reading in the
// manufacturer data (after the 6-byte MAC); the original Meter only in the service data.
function parseAdvert(mfr, svc) {
  let t = null;
  if (mfr && mfr.length >= 11) t = mfr.subarray(8, 11);
  else if (svc && svc.length >= 6) t = svc.subarray(3, 6);
  if (!t) return null;

  const sign = (t[1] & 0x80) ? 1 : -1;
  const temperature = Math.round(sign * ((t[1] & 0x7f) + (t[0] & 0x0f) / 10) * 10) / 10;
  const humidity = t[2] & 0x7f;
  const out = { temperature, humidity };
  if (svc && svc.length >= 3) {
    out.battery = svc[2] & 0x7f;
    out.model = MODELS[svc[0] & 0x7f] || null;
  }
  return out;
}

class SwitchBotDriver extends EventEmitter {
  constructor(config) {
    super();
    this.name = config.name;
    this.id = config.id;
    this.mac = ble.normaliseMac(config.mac);
    this.state = {};
    this._lastEmit = 0;
    this._unsubscribe = null;
  }

  get capabilities() { return ['temperature', 'humidity']; }

  init() {
    if (!this.mac) {
      console.warn(`[SwitchBot:${this.name}] Needs a Bluetooth MAC address, like C5:85:C5:46:62:67`);
      return;
    }
    this._unsubscribe = ble.subscribe(this.mac, advert => {
      const mfr = advert.mfr[SWITCHBOT_COMPANY_ID] || null;
      const svc = advert.svc[SERVICE_UUID] || null;
      const reading = (mfr || svc) && parseAdvert(mfr, svc);
      if (reading) this.update(reading, advert.source);
    });
  }

  update(reading, source) {
    const next = { temperature: reading.temperature, humidity: reading.humidity };
    if (reading.battery !== undefined) next.battery = reading.battery;
    else if (this.state.battery !== undefined) next.battery = this.state.battery;

    const changed = JSON.stringify(next) !== JSON.stringify(this.state);
    if (!changed && Date.now() - this._lastEmit < HEARTBEAT_MS) return;

    if (!this.model && reading.model) {
      this.model = reading.model;
      console.log(`[SwitchBot:${this.name}] Found ${reading.model} via ${source} — ${next.temperature}°C, ${next.humidity}%`);
    }
    this.state = next;
    this._lastEmit = Date.now();
    this.emit('state', { ...this.state });
  }

  get(capability) {
    return this.state[capability];
  }

  async set() {} // sensors only

  destroy() {
    if (this._unsubscribe) this._unsubscribe();
    this._unsubscribe = null;
  }
}

module.exports = {
  name: 'switchbot',
  parseAdvert,
  async init(config) {
    const driver = new SwitchBotDriver(config);
    driver.init();
    return driver;
  },
};
