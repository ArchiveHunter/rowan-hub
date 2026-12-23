'use strict';

const { Endpoint } = require('@matter/main');
const { BridgedDeviceBasicInformationServer } = require('@matter/main/behaviors/bridged-device-basic-information');
const { ColorControlServer } = require('@matter/main/behaviors/color-control');
const { FixedLabelServer } = require('@matter/main/behaviors/fixed-label');
const { OnOffPlugInUnitDevice } = require('@matter/main/devices/on-off-plug-in-unit');
const { DimmableLightDevice } = require('@matter/main/devices/dimmable-light');
const { ExtendedColorLightDevice } = require('@matter/main/devices/extended-color-light');
const { ColorTemperatureLightDevice } = require('@matter/main/devices/color-temperature-light');
const { ContactSensorDevice } = require('@matter/main/devices/contact-sensor');
const { OccupancySensorDevice } = require('@matter/main/devices/occupancy-sensor');
const { TemperatureSensorDevice } = require('@matter/main/devices/temperature-sensor');
const { HumiditySensorDevice } = require('@matter/main/devices/humidity-sensor');
const activityLog = require('./activity-log');

// HS + CT + XY — all three features needed for ExtendedColorLight compliance
const HsColorLightDevice = ExtendedColorLightDevice.with(
  ColorControlServer.with('HueSaturation', 'ColorTemperature', 'Xy')
);

// ── Helpers ───────────────────────────────────────────────────────────────────

// Matter's way for a bridge to say which devices share a room: a Fixed Label "room" entry
// on each bridged endpoint (core spec 9.8). Home apps decide whether to use it as a hint.
// Label values are limited to 16 bytes.
function roomLabel(config) {
  const room = String(config.room || '').trim();
  if (!room) return { labelList: [] };
  let value = room;
  while (Buffer.byteLength(value) > 16) value = value.slice(0, -1);
  return { labelList: [{ label: 'room', value }] };
}

function bridgeInfo(config, label) {
  const name = label || config.name;
  return {
    nodeLabel: name,
    productName: name,
    productLabel: name,
    serialNumber: `rowan-${config.id}`.slice(0, 32),
    reachable: true,
  };
}

function logErr(name, cap, e) {
  console.error(`[Matter:${name}] set ${cap} failed: ${e.message}`);
}

// Remembers which home app is changing an endpoint's on/off (only `$Changing` listeners get the
// Matter context), so the `$Changed` handler can put it in the activity log.
function trackOrigin(endpoint) {
  let origin = null;
  endpoint.events.onOff.onOff$Changing.on((value, old, context) => { origin = activityLog.matterOrigin(context); });
  return () => { const o = origin; origin = null; return o; }; // null = a local write
}

// ── Entry point ───────────────────────────────────────────────────────────────

function buildEndpoints(deviceConfig, driver) {
  const caps = driver.capabilities || [];

  if (caps.includes('hvacMode') || caps.includes('targetTemperature')) {
    return [buildThermostatEndpoint(deviceConfig, driver)];
  }

  if (!caps.includes('power') && caps.some(c => ['temperature', 'humidity', 'contact', 'motion'].includes(c))) {
    return buildSensorEndpoints(deviceConfig, driver, caps);
  }

  const endpoints = [buildLightOrSwitchEndpoint(deviceConfig, driver, caps)];

  if (Array.isArray(deviceConfig.presets) && deviceConfig.presets.length > 0) {
    for (const preset of deviceConfig.presets) {
      endpoints.push(buildPresetEndpoint(deviceConfig, driver, preset));
    }
  }

  return endpoints;
}

// ── Light / switch endpoint ───────────────────────────────────────────────────

function buildLightOrSwitchEndpoint(deviceConfig, driver, caps) {
  const hasBrightness = caps.includes('brightness');
  const hasColor      = caps.includes('color');
  const hasColorTemp  = caps.includes('colorTemp');
  const name          = deviceConfig.name;

  let DeviceBase;
  if (hasBrightness && hasColor) {
    DeviceBase = HsColorLightDevice;
  } else if (hasBrightness && hasColorTemp) {
    DeviceBase = ColorTemperatureLightDevice;
  } else if (hasBrightness) {
    DeviceBase = DimmableLightDevice;
  } else {
    DeviceBase = OnOffPlugInUnitDevice;
  }

  // colorMode is mandatory but absent from the SDK's default State — inject it
  // (0 = HueSaturation, 2 = ColorTemperatureMireds)
  const endpointOptions = {
    id: deviceConfig.id,
    fixedLabel: roomLabel(deviceConfig),
    bridgedDeviceBasicInformation: bridgeInfo(deviceConfig),
  };
  const ctInit = hasColor || hasColorTemp ? {
    colorTempPhysicalMinMireds: 153,
    colorTempPhysicalMaxMireds: 500,
    coupleColorTempToLevelMinMireds: 153,
  } : {};
  if (hasColor) {
    endpointOptions.colorControl = { colorMode: 0, ...ctInit };
  } else if (hasColorTemp) {
    endpointOptions.colorControl = { colorMode: 2, ...ctInit };
  }

  const endpoint = new Endpoint(DeviceBase.with(BridgedDeviceBasicInformationServer, FixedLabelServer), endpointOptions);

  let syncing = false;
  const takeOrigin = trackOrigin(endpoint);

  // ── Matter → driver ────────────────────────────────────────────────────────

  endpoint.events.onOff.onOff$Changed.on(async value => {
    if (syncing) return;
    activityLog.run(deviceConfig.id, name, 'power', value, takeOrigin() || { source: 'matter' },
      () => driver.set('power', value)).catch(e => logErr(name, 'power', e));
  });

  if (hasBrightness) {
    endpoint.events.levelControl.currentLevel$Changed.on(async value => {
      if (syncing || value == null) return;
      // Matter level: 1–254 → Hazel brightness: 0–100
      driver.set('brightness', Math.round(value * 100 / 254)).catch(e => logErr(name, 'brightness', e));
    });
  }

  if (hasColor) {
    endpoint.events.colorControl.currentHue$Changed.on(async value => {
      if (syncing || value == null) return;
      // Matter hue: 0–254 → degrees: 0–360
      driver.set('hue', Math.round(value * 360 / 254)).catch(e => logErr(name, 'hue', e));
    });
    endpoint.events.colorControl.currentSaturation$Changed.on(async value => {
      if (syncing || value == null) return;
      // Matter saturation: 0–254 → percent: 0–100
      driver.set('saturation', Math.round(value * 100 / 254)).catch(e => logErr(name, 'saturation', e));
    });
  }

  if (hasColorTemp) {
    endpoint.events.colorControl.colorTemperatureMireds$Changed.on(async value => {
      if (syncing || value == null) return;
      driver.set('colorTemp', value).catch(e => logErr(name, 'colorTemp', e));
    });
  }

  // ── driver → Matter ────────────────────────────────────────────────────────

  driver.on('state', async state => {
    syncing = true;
    try {
      const updates = {};

      if (state.on !== undefined) {
        updates.onOff = { onOff: Boolean(state.on) };
      }

      if (hasBrightness && state.brightness !== undefined) {
        // Hazel brightness: 0–100 → Matter level: 1–254
        updates.levelControl = { currentLevel: Math.max(1, Math.round(state.brightness * 254 / 100)) };
      }

      if (hasColor) {
        const cc = {};
        if (state.hue !== undefined)        cc.currentHue        = Math.round(state.hue * 254 / 360);
        if (state.saturation !== undefined) cc.currentSaturation = Math.round(state.saturation * 254 / 100);
        if (Object.keys(cc).length)         updates.colorControl = cc;
      }

      if (hasColorTemp && state.colorTemp !== undefined) {
        updates.colorControl = { ...(updates.colorControl || {}), colorTemperatureMireds: state.colorTemp };
      }

      if (Object.keys(updates).length) await endpoint.set(updates);
    } catch (e) {
      console.warn(`[Matter:${name}] state sync failed: ${e.message}`);
    } finally {
      syncing = false;
    }
  });

  return endpoint;
}

// ── Sensor endpoints ──────────────────────────────────────────────────────────

function buildSensorEndpoints(deviceConfig, driver, caps) {
  const endpoints = [];

  if (caps.includes('temperature')) {
    const ep = new Endpoint(
      TemperatureSensorDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
      {
        id: `${deviceConfig.id}-temp`,
        fixedLabel: roomLabel(deviceConfig),
        bridgedDeviceBasicInformation: bridgeInfo(deviceConfig, `${deviceConfig.name} Temperature`),
        temperatureMeasurement: { measuredValue: 2000 }, // default 20°C
      }
    );
    driver.on('state', async state => {
      if (state.temperature !== undefined) {
        // Hazel: °C → Matter: 0.01°C
        try { await ep.set({ temperatureMeasurement: { measuredValue: Math.round(state.temperature * 100) } }); } catch {}
      }
    });
    endpoints.push(ep);
  }

  if (caps.includes('humidity')) {
    const ep = new Endpoint(
      HumiditySensorDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
      {
        id: `${deviceConfig.id}-humidity`,
        fixedLabel: roomLabel(deviceConfig),
        bridgedDeviceBasicInformation: bridgeInfo(deviceConfig, `${deviceConfig.name} Humidity`),
        relativeHumidityMeasurement: { measuredValue: 5000 }, // default 50%
      }
    );
    driver.on('state', async state => {
      if (state.humidity !== undefined) {
        // Hazel: % → Matter: 0.01%
        try { await ep.set({ relativeHumidityMeasurement: { measuredValue: Math.round(state.humidity * 100) } }); } catch {}
      }
    });
    endpoints.push(ep);
  }

  if (caps.includes('contact')) {
    const ep = new Endpoint(
      ContactSensorDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
      {
        id: `${deviceConfig.id}-contact`,
        fixedLabel: roomLabel(deviceConfig),
        bridgedDeviceBasicInformation: bridgeInfo(deviceConfig, `${deviceConfig.name} Contact`),
        booleanState: { stateValue: true }, // true = closed/normal
      }
    );
    driver.on('state', async state => {
      if (state.contact !== undefined) {
        // contact: false = open/alarm → stateValue: false
        try { await ep.set({ booleanState: { stateValue: state.contact !== false } }); } catch {}
      }
    });
    endpoints.push(ep);
  }

  if (caps.includes('motion')) {
    const ep = new Endpoint(
      OccupancySensorDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
      {
        id: `${deviceConfig.id}-motion`,
        fixedLabel: roomLabel(deviceConfig),
        bridgedDeviceBasicInformation: bridgeInfo(deviceConfig, `${deviceConfig.name} Motion`),
        occupancySensing: { occupancy: { occupied: false } },
      }
    );
    driver.on('state', async state => {
      if (state.motion !== undefined) {
        try { await ep.set({ occupancySensing: { occupancy: { occupied: Boolean(state.motion) } } }); } catch {}
      }
    });
    endpoints.push(ep);
  }

  return endpoints;
}

// ── Thermostat endpoint ───────────────────────────────────────────────────────

function buildThermostatEndpoint(deviceConfig, driver) {
  // TODO: implement full Matter Thermostat cluster (complex mandatory attribute set).
  // For now, map HVAC on/off to a simple switch — replace with ThermostatDevice in a later iteration.
  const name = deviceConfig.name;

  const endpoint = new Endpoint(
    OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
    {
      id: deviceConfig.id,
      fixedLabel: roomLabel(deviceConfig),
      bridgedDeviceBasicInformation: bridgeInfo(deviceConfig),
    }
  );

  let syncing = false;
  const takeOrigin = trackOrigin(endpoint);

  endpoint.events.onOff.onOff$Changed.on(async value => {
    if (syncing) return;
    activityLog.run(deviceConfig.id, name, 'hvacMode', value ? 1 : 0, takeOrigin() || { source: 'matter' },
      () => driver.set('hvacMode', value ? 1 : 0)).catch(e => logErr(name, 'hvacMode', e));
  });

  driver.on('state', async state => {
    syncing = true;
    try {
      if (state.hvacMode !== undefined) {
        await endpoint.set({ onOff: { onOff: state.hvacMode !== 0 } });
      }
    } catch (e) {
      console.warn(`[Matter:${name}] state sync failed: ${e.message}`);
    } finally {
      syncing = false;
    }
  });

  return endpoint;
}

// ── Preset switch endpoints (WLED) ────────────────────────────────────────────

function buildPresetEndpoint(deviceConfig, driver, presetName) {
  const slug = presetName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const id    = `${deviceConfig.id}-preset-${slug}`;
  const label = `${deviceConfig.name} — ${presetName}`;

  const endpoint = new Endpoint(
    OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
    {
      id,
      fixedLabel: roomLabel(deviceConfig),
      bridgedDeviceBasicInformation: {
        nodeLabel: label,
        productName: label,
        productLabel: label,
        serialNumber: `rowan-${id}`.slice(0, 32),
        reachable: true,
      },
    }
  );

  const takeOrigin = trackOrigin(endpoint);

  endpoint.events.onOff.onOff$Changed.on(async value => {
    // Local writes (reflecting the active preset below) carry no Matter context
    const origin = takeOrigin();
    if (!origin) return;
    if (value) {
      activityLog.run(deviceConfig.id, deviceConfig.name, 'preset', presetName, origin,
        () => driver.set('preset', presetName)).catch(e => logErr(label, 'preset', e));
    } else {
      const active  = driver.get('activePreset');
      const presetId = driver.getPresetId(presetName);
      if (presetId >= 0 && active === presetId) {
        activityLog.run(deviceConfig.id, deviceConfig.name, 'power', false, origin,
          () => driver.set('power', false)).catch(e => logErr(label, 'power', e));
      }
    }
  });

  // Reflect active preset state back to the switch
  driver.on('state', async state => {
    if (state.activePreset !== undefined) {
      const presetId = driver.getPresetId(presetName);
      const isActive = presetId >= 0 && state.activePreset === presetId;
      try { await endpoint.set({ onOff: { onOff: isActive } }); } catch {}
    }
  });

  return endpoint;
}

// ── Group endpoint ────────────────────────────────────────────────────────────

// One switch standing in for several devices: on while any member is on; switching it switches
// every member. Members that are disabled or missing are skipped.
function buildGroupEndpoint(group, registry) {
  const id = `group-${group.id}`;
  const endpoint = new Endpoint(
    OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer, FixedLabelServer),
    {
      id,
      fixedLabel: roomLabel(group),
      bridgedDeviceBasicInformation: {
        ...bridgeInfo({ ...group, id }),
        serialNumber: `rowan-group-${group.id}`.slice(0, 32),
      },
      onOff: { onOff: anyMemberOn(group, registry) },
    }
  );

  let syncing = false;
  const takeOrigin = trackOrigin(endpoint);

  endpoint.events.onOff.onOff$Changed.on(async value => {
    if (syncing) return;
    const origin = { ...(takeOrigin() || { source: 'matter' }), group: group.name };
    await Promise.all(group.members.filter(m => registry.get(m)).map(m =>
      registry.set(m, 'power', value, origin).catch(e => logErr(`${group.name} → ${m}`, 'power', e))));
  });

  registry.on('state', async ({ deviceId }) => {
    if (!group.members.includes(deviceId)) return;
    const on = anyMemberOn(group, registry);
    syncing = true;
    try {
      if (endpoint.state.onOff.onOff !== on) await endpoint.set({ onOff: { onOff: on } });
    } catch (e) {
      console.warn(`[Matter:${group.name}] state sync failed: ${e.message}`);
    } finally {
      syncing = false;
    }
  });

  return endpoint;
}

function anyMemberOn(group, registry) {
  return group.members.some(m => registry.get(m)?.state?.on === true);
}

module.exports = { buildEndpoints, buildGroupEndpoint };
