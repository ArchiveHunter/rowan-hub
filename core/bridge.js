require('@matter/main/platform');

const path = require('path');
const { Endpoint, Environment, ServerNode, VendorId } = require('@matter/main');
const { AggregatorEndpoint } = require('@matter/main/endpoints/aggregator');
const { BridgedDeviceBasicInformationServer } = require('@matter/main/behaviors/bridged-device-basic-information');
const { OnOffPlugInUnitDevice } = require('@matter/main/devices/on-off-plug-in-unit');
const { ContactSensorDevice } = require('@matter/main/devices/contact-sensor');
const { DeviceCommissioner } = require('@matter/protocol');
const { buildEndpoints, buildGroupEndpoint } = require('./device-builder');
const activityLog = require('./activity-log');

// Long enough for a home app to notice and start a routine on "opened"
const SCENE_SENSOR_OPEN_MS = 10 * 1000;

class RowanHubBridge {
  constructor(config) {
    this.config = config;
    this._server = null;
    this._aggregator = null;
    this._deviceEndpoints = new Map(); // deviceId → Endpoint[]
    this._sceneSensors = new Map(); // sceneId → { endpoint, timer }
    this._windowOpen = false;
    this._hiddenDevices = new Set(); // group members kept out of the home apps
  }

  // Fixed at startup, like the groups themselves — so enabling a device later follows the same rule
  setHiddenDevices(ids) {
    this._hiddenDevices = new Set(ids);
  }

  async init() {
    Environment.default.vars.set('storage.path', path.join(__dirname, '..', 'matter-storage'));

    const uniqueId = 'hazel-bridge'; // kept for continuity — changing would wipe commissioning

    this._server = await ServerNode.create({
      id: uniqueId,
      network: {
        port: this.config.port || 5540,
      },
      commissioning: {
        passcode: this.config.passcode || 20202021,
        discriminator: this.config.discriminator || 3840,
      },
      productDescription: {
        name: this.config.name || 'Rowan Hub',
        deviceType: AggregatorEndpoint.deviceType,
      },
      basicInformation: {
        vendorName: 'Rowan Hub',
        vendorId: VendorId(0xfff1),
        nodeLabel: this.config.name || 'Rowan Hub',
        productName: 'Rowan Hub Matter Bridge',
        productLabel: 'Matter Bridge',
        productId: 0x8000,
        serialNumber: 'rowan-hub-bridge',
        uniqueId,
        hardwareVersion: 1,
        hardwareVersionString: '1',
        softwareVersion: 18,
        softwareVersionString: require('../package.json').version,
      },
    });

    // Which home app a Matter command came from, for the activity log
    activityLog.setFabricResolver(index =>
      (this._server.state.operationalCredentials?.fabrics || []).find(f => f.fabricIndex === index) || null);

    this._aggregator = new Endpoint(AggregatorEndpoint, { id: 'aggregator' });
    await this._server.add(this._aggregator);
  }

  async addDevice(deviceConfig, driver) {
    if (this._hiddenDevices.has(deviceConfig.id)) {
      console.log(`[Rowan Hub] ${deviceConfig.name}: shown in home apps through its group only`);
      return;
    }
    const endpoints = buildEndpoints(deviceConfig, driver);
    for (const ep of endpoints) {
      await this._aggregator.add(ep);
    }
    this._deviceEndpoints.set(deviceConfig.id, endpoints);
    const names = endpoints.map(e => e.id).join(', ');
    console.log(`[Rowan Hub] Registered: ${names}`);
  }

  async removeDevice(deviceId) {
    const endpoints = this._deviceEndpoints.get(deviceId);
    if (!endpoints) return;
    for (const ep of endpoints) {
      try { await ep.close(); } catch {}
    }
    this._deviceEndpoints.delete(deviceId);
    console.log(`[Rowan Hub] Removed from Matter: ${deviceId}`);
  }

  async addScene(scene, registry) {
    const endpoint = new Endpoint(
      OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer),
      {
        id: `scene-${scene.id}`,
        bridgedDeviceBasicInformation: {
          nodeLabel: scene.name,
          productName: scene.name,
          productLabel: scene.name,
          serialNumber: `rowan-scene-${scene.id}`.slice(0, 32),
          reachable: true,
        },
      }
    );
    await this._aggregator.add(endpoint);
    if (scene.triggerSensor) await this._addSceneSensor(scene);

    let triggering = false;
    let origin = null;
    endpoint.events.onOff.onOff$Changing.on((value, old, context) => { origin = activityLog.matterOrigin(context); });
    endpoint.events.onOff.onOff$Changed.on(async value => {
      if (!value || triggering) return;
      triggering = true;
      const sceneOrigin = { ...(origin || { source: 'matter' }), scene: scene.name };
      origin = null;
      this.pulseSceneSensor(scene.id);
      // Errors must not skip the reset below, or the scene stays latched and never fires again
      for (const action of scene.actions || []) {
        try {
          await registry.set(action.device, action.capability, action.value, sceneOrigin);
        } catch (e) {
          console.error(`[Rowan Hub] Scene "${scene.name}" action failed (${action.device}): ${e.message}`);
        }
      }
      setTimeout(async () => {
        try { await endpoint.set({ onOff: { onOff: false } }); } catch {}
        triggering = false;
      }, 1000);
    });

    console.log(`[Rowan Hub] Registered scene: ${scene.name}`);
  }

  async addGroup(group, registry) {
    await this._aggregator.add(buildGroupEndpoint(group, registry));
    console.log(`[Rowan Hub] Registered group: ${group.name} (${group.members.length} devices)`);
  }

  // A contact sensor that opens for a few seconds whenever the scene runs. Home apps can't run
  // each other's routines, but they can all react to a sensor — so a Siri scene can start an
  // Alexa routine (music, speech) through this.
  async _addSceneSensor(scene) {
    const endpoint = new Endpoint(
      ContactSensorDevice.with(BridgedDeviceBasicInformationServer),
      {
        id: `scene-${scene.id}-sensor`,
        bridgedDeviceBasicInformation: {
          nodeLabel: `${scene.name} Trigger`,
          productName: `${scene.name} Trigger`,
          productLabel: 'Scene trigger sensor',
          serialNumber: `rowan-scnsr-${scene.id}`.slice(0, 32),
          reachable: true,
        },
        booleanState: { stateValue: true }, // true = closed
      }
    );
    await this._aggregator.add(endpoint);
    this._sceneSensors.set(scene.id, { endpoint, timer: null });
  }

  pulseSceneSensor(sceneId) {
    const sensor = this._sceneSensors.get(sceneId);
    if (!sensor) return;
    clearTimeout(sensor.timer);
    sensor.endpoint.set({ booleanState: { stateValue: false } }).catch(() => {});
    sensor.timer = setTimeout(() => {
      sensor.endpoint.set({ booleanState: { stateValue: true } }).catch(() => {});
    }, SCENE_SENSOR_OPEN_MS);
  }

  async start() {
    await this._server.start();
    const port = this.config.port || 5540;
    const passcode = this.config.passcode || 20202021;
    const discriminator = this.config.discriminator || 3840;
    console.log(`[Rowan Hub] Matter bridge started on port ${port}`);
    console.log(`[Rowan Hub] Passcode: ${passcode} · Discriminator: ${discriminator}`);
    console.log(`[Rowan Hub] QR code printed above — scan with Home / Google Home / Alexa app`);
  }

  async openCommissioningWindow() {
    const commissioner = this._server.env.get(DeviceCommissioner);
    this._windowOpen = true;
    await commissioner.allowBasicCommissioning(() => {
      this._windowOpen = false;
    });
  }

  getCommissioningInfo() {
    let qrPairingCode = null, manualPairingCode = null, fabrics = [];
    try {
      const codes = this._server?.state?.commissioning?.pairingCodes;
      qrPairingCode = codes?.qrPairingCode ?? null;
      manualPairingCode = codes?.manualPairingCode ?? null;
    } catch {}
    try {
      // Which home apps (Matter fabrics) the bridge is paired with
      fabrics = (this._server?.state?.operationalCredentials?.fabrics || [])
        .map(f => ({ vendorId: f.vendorId, label: f.label || '' }));
    } catch {}
    return {
      passcode: this.config.passcode || 20202021,
      discriminator: this.config.discriminator || 3840,
      port: this.config.port || 5540,
      commissioned: this._server?.lifecycle?.isCommissioned ?? false,
      qrPairingCode,
      manualPairingCode,
      fabrics,
      windowStatus: this._windowOpen ? 2 : 0,
    };
  }
}

module.exports = { RowanHubBridge };
