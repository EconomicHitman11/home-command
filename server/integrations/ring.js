/**
 * RING INTEGRATION
 *
 * Uses ring-client-api (unofficial) for camera access and control.
 *
 * Setup steps:
 * 1. Run `node integrations/ring.js --auth` to generate a refresh token
 * 2. You'll need to approve a 2FA prompt on your phone
 * 3. Add the resulting RING_REFRESH_TOKEN to .env
 */

const { EventEmitter } = require('events');

class RingIntegration extends EventEmitter {
  constructor() {
    super();
    this.id = 'ring';
    this.name = 'Ring';
    this.ringApi = null;
    this.devices = [];
    this.connected = false;
  }

  async initialize(config) {
    const refreshToken = config.refreshToken || process.env.RING_REFRESH_TOKEN;

    if (!refreshToken) {
      console.log('[Ring] No refresh token configured. Run: node integrations/ring.js --auth');
      return;
    }

    try {
      const { RingApi } = require('ring-client-api');

      this.ringApi = new RingApi({
        refreshToken,
        cameraStatusPollingSeconds: 20,
        locationModePollingSeconds: 20,
      });

      // ring-client-api emits a new token when it refreshes
      this.ringApi.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => {
        console.log('[Ring] Token refreshed. Update .env: RING_REFRESH_TOKEN=' + newRefreshToken);
        // In production: persist to encrypted storage
      });

      await this._loadDevices();
      this.connected = true;
    } catch (err) {
      console.error('[Ring] Initialization failed:', err.message);
      if (err.message.includes('Cannot find module')) {
        console.log('[Ring] Install ring-client-api: npm install ring-client-api');
      }
      throw err;
    }
  }

  async _loadDevices() {
    const cameras = await this.ringApi.getCameras();

    this.devices = cameras.map(cam => {
      // Subscribe to motion events
      cam.onMotionDetected.subscribe(motionDetected => {
        const device = this.devices.find(d => d._ringId === cam.id);
        if (device) {
          device.state.motionDetected = motionDetected;
          this.emit('deviceUpdate', { deviceId: device.id, state: device.state });
        }
      });

      // Subscribe to doorbell presses
      if (cam.isDoorbell) {
        cam.onDoorbellPressed.subscribe(() => {
          const device = this.devices.find(d => d._ringId === cam.id);
          if (device) {
            device.state.doorbellPressed = true;
            this.emit('deviceUpdate', { deviceId: device.id, state: device.state });
            setTimeout(() => {
              device.state.doorbellPressed = false;
              this.emit('deviceUpdate', { deviceId: device.id, state: device.state });
            }, 10000);
          }
        });
      }

      return {
        id: `ring-${cam.id}`,
        integrationId: 'ring',
        name: cam.name,
        type: 'camera',
        room: cam.data.description || 'Unknown',
        online: cam.data.alerts?.connection !== 'offline',
        capabilities: [
          'stream',
          'motion_detect',
          cam.hasLight ? 'light' : null,
          cam.hasSiren ? 'siren' : null,
          cam.isDoorbell ? 'doorbell' : null,
          'two_way_audio',
          'snapshot',
        ].filter(Boolean),
        state: {
          recording: cam.data.settings?.motion_detection_enabled !== false,
          motionDetected: false,
          doorbellPressed: false,
          lightOn: false,
          batteryLevel: cam.batteryLevel ?? null,
        },
        _ringId: cam.id,
        _ringCamera: cam,
      };
    });

    console.log(`[Ring] Loaded ${this.devices.length} cameras`);
    return this.devices;
  }

  async getDevices() {
    return this.devices.map(d => {
      const { _ringCamera, ...device } = d;
      return device;
    });
  }

  async getDeviceState(deviceId) {
    const device = this.devices.find(d => d.id === deviceId);
    return device?.state || {};
  }

  async executeCommand(deviceId, command, params) {
    const device = this.devices.find(d => d.id === deviceId);
    if (!device) throw new Error(`Ring device not found: ${deviceId}`);

    const cam = device._ringCamera;
    if (!cam) throw new Error('Ring camera reference lost');

    switch (command) {
      case 'start_stream': {
        const sipSession = await cam.streamVideo({
          output: ['-f', 'rtsp', `rtsp://localhost:8554/${device.id}`],
        });
        return {
          state: { streaming: true },
          streamUrl: `rtsp://localhost:8554/${device.id}`,
        };
      }

      case 'get_snapshot': {
        const snapshot = await cam.getSnapshot();
        const base64 = snapshot.toString('base64');
        return {
          state: {},
          snapshot: `data:image/jpeg;base64,${base64}`,
        };
      }

      case 'toggle_light':
        if (cam.hasLight) {
          await cam.setLight(params?.on ?? !device.state.lightOn);
          device.state.lightOn = params?.on ?? !device.state.lightOn;
          return { state: { lightOn: device.state.lightOn } };
        }
        throw new Error('Camera does not have a light');

      case 'trigger_siren':
        if (cam.hasSiren) {
          await cam.playSiren();
          return { state: { sirenActive: true } };
        }
        throw new Error('Camera does not have a siren');

      case 'stop_siren':
        if (cam.hasSiren) {
          await cam.stopSiren();
          return { state: { sirenActive: false } };
        }
        throw new Error('Camera does not have a siren');

      default:
        throw new Error(`Unknown Ring command: ${command}`);
    }
  }

  subscribe(callback) {
    this.on('deviceUpdate', callback);
    return () => this.off('deviceUpdate', callback);
  }

  async disconnect() {
    this.connected = false;
    this.ringApi = null;
  }
}

// ============================================
// AUTH UTILITY - Generate refresh token
// ============================================
async function authenticate() {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise(r => rl.question(q, r));

  console.log('\n=== Ring Authentication ===\n');
  console.log('This will generate a refresh token for the Ring API.');
  console.log('You will need to approve a 2FA prompt on your phone.\n');

  const email = await ask('Ring email: ');
  const password = await ask('Ring password: ');

  try {
    const { RingApi } = require('ring-client-api');

    const ringApi = new RingApi({
      email,
      password,
    });

    // This will trigger 2FA
    console.log('\nCheck your phone/email for a 2FA code...');
    const twoFactorCode = await ask('2FA code: ');

    // Retry with 2FA
    const ringApi2 = new RingApi({
      email,
      password,
      // The ring-client-api handles 2FA internally
    });

    ringApi2.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => {
      console.log('\n=== SUCCESS ===');
      console.log('Add this to your .env file:\n');
      console.log(`RING_REFRESH_TOKEN=${newRefreshToken}\n`);
      rl.close();
      process.exit(0);
    });

    // Trigger auth by requesting cameras
    await ringApi2.getCameras();
  } catch (err) {
    if (err.message.includes('Cannot find module')) {
      console.error('\nInstall ring-client-api first: npm install ring-client-api');
    } else {
      console.error('\nAuth failed:', err.message);
    }
    rl.close();
    process.exit(1);
  }
}

if (require.main === module && process.argv.includes('--auth')) {
  authenticate();
}

module.exports = RingIntegration;
