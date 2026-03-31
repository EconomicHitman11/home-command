/**
 * LUTRON CASETA INTEGRATION
 *
 * Connects to Lutron Smart Bridge Pro via the LEAP protocol over TLS.
 * Requires: Smart Bridge Pro (not the regular Smart Bridge)
 *
 * Setup steps:
 * 1. Press the button on your Smart Bridge Pro for 10 seconds until LEDs flash
 * 2. Run `node integrations/lutron.js --pair` to generate certs
 * 3. Certs are saved to server/certs/ and bridge IP to .env
 */

const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const CERT_DIR = path.join(__dirname, '..', 'certs');
const LEAP_PORT = 8081;

class LutronCaseta extends EventEmitter {
  constructor() {
    super();
    this.id = 'lutron';
    this.name = 'Lutron Caseta';
    this.client = null;
    this.devices = [];
    this.connected = false;
    this.messageBuffer = '';
    this.pendingRequests = new Map();
    this.requestId = 0;
  }

  async initialize(config) {
    this.bridgeIp = config.bridgeIp || process.env.LUTRON_BRIDGE_IP;
    const certPath = config.certPath || process.env.LUTRON_CERT_PATH || path.join(CERT_DIR, 'lutron.pem');
    const keyPath = config.keyPath || process.env.LUTRON_KEY_PATH || path.join(CERT_DIR, 'lutron-key.pem');

    if (!this.bridgeIp) {
      throw new Error('LUTRON_BRIDGE_IP not configured. Set it in .env or pass bridgeIp in config.');
    }

    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
      throw new Error(
        'Lutron certificates not found. Run pairing first:\n' +
        '  1. Press Smart Bridge Pro button for 10 seconds\n' +
        '  2. Run: node integrations/lutron.js --pair'
      );
    }

    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);

    return new Promise((resolve, reject) => {
      this.client = tls.connect({
        host: this.bridgeIp,
        port: LEAP_PORT,
        cert,
        key,
        rejectUnauthorized: false,
      }, () => {
        this.connected = true;
        console.log(`[Lutron] Connected to Smart Bridge at ${this.bridgeIp}`);
        this._loadDevices().then(resolve).catch(reject);
      });

      this.client.on('data', (data) => this._handleData(data));
      this.client.on('error', (err) => {
        console.error('[Lutron] Connection error:', err.message);
        this.connected = false;
        reject(err);
      });
      this.client.on('close', () => {
        this.connected = false;
        console.log('[Lutron] Connection closed. Reconnecting in 5s...');
        setTimeout(() => this.initialize(config).catch(console.error), 5000);
      });

      setTimeout(() => reject(new Error('Lutron connection timeout')), 10000);
    });
  }

  _handleData(data) {
    this.messageBuffer += data.toString();
    const messages = this.messageBuffer.split('\r\n');
    this.messageBuffer = messages.pop();

    for (const msg of messages) {
      if (!msg.trim()) continue;
      try {
        const parsed = JSON.parse(msg);
        // Handle responses to our requests
        if (parsed.Header?.MessageBodyType === 'MultipleDeviceDefinition') {
          this._resolveRequest('devices', parsed.Body?.Devices || []);
        }
        if (parsed.Header?.MessageBodyType === 'MultipleZoneStatus') {
          this._resolveRequest('zones', parsed.Body?.ZoneStatuses || []);
        }
        // Handle subscription events (device state changes)
        if (parsed.Header?.MessageBodyType === 'ZoneStatus') {
          const zone = parsed.Body?.ZoneStatus;
          if (zone) this._handleZoneUpdate(zone);
        }
      } catch (e) {
        // Partial message, will be completed on next data event
      }
    }
  }

  _sendRequest(url, method = 'ReadRequest') {
    const id = ++this.requestId;
    const msg = JSON.stringify({
      CommuniqueType: method,
      Header: { Url: url },
    }) + '\r\n';
    this.client.write(msg);
    return id;
  }

  _resolveRequest(key, data) {
    const handler = this.pendingRequests.get(key);
    if (handler) {
      handler(data);
      this.pendingRequests.delete(key);
    }
  }

  _waitForResponse(key, timeout = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key);
        reject(new Error(`Lutron response timeout for ${key}`));
      }, timeout);
      this.pendingRequests.set(key, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
  }

  async _loadDevices() {
    // Get device definitions
    const devicePromise = this._waitForResponse('devices');
    this._sendRequest('/device');
    const rawDevices = await devicePromise;

    // Get zone statuses (brightness levels)
    const zonePromise = this._waitForResponse('zones');
    this._sendRequest('/zone/status');
    const zoneStatuses = await zonePromise;

    // Subscribe to zone events for real-time updates
    this._sendRequest('/zone/status', 'SubscribeRequest');

    // Map Lutron devices to our format
    const zoneMap = new Map();
    zoneStatuses.forEach(z => {
      const zoneHref = z.Zone?.href;
      if (zoneHref) zoneMap.set(zoneHref, z);
    });

    this.devices = rawDevices
      .filter(d => d.DeviceType === 'WallDimmer' || d.DeviceType === 'WallSwitch' || d.DeviceType === 'PlugInDimmer')
      .map(d => {
        const zoneHref = d.LocalZones?.[0]?.href;
        const zoneStatus = zoneMap.get(zoneHref);
        const brightness = zoneStatus?.Level ?? 0;

        return {
          id: `lutron-${d.SerialNumber}`,
          integrationId: 'lutron',
          name: d.Name || d.FullyQualifiedName?.join(' ') || `Device ${d.SerialNumber}`,
          type: 'light',
          room: d.AssociatedArea?.Name || 'Unknown',
          online: true,
          capabilities: d.DeviceType === 'WallSwitch' ? ['on_off'] : ['on_off', 'brightness'],
          state: {
            on: brightness > 0,
            brightness,
          },
          _lutronHref: d.href,
          _zoneHref: zoneHref,
        };
      });

    console.log(`[Lutron] Loaded ${this.devices.length} devices`);
    return this.devices;
  }

  _handleZoneUpdate(zoneStatus) {
    const zoneHref = zoneStatus.Zone?.href;
    const device = this.devices.find(d => d._zoneHref === zoneHref);
    if (device) {
      const brightness = zoneStatus.Level ?? device.state.brightness;
      device.state = { on: brightness > 0, brightness };
      this.emit('deviceUpdate', { deviceId: device.id, state: device.state });
    }
  }

  async getDevices() {
    return this.devices;
  }

  async getDeviceState(deviceId) {
    const device = this.devices.find(d => d.id === deviceId);
    return device?.state || {};
  }

  async executeCommand(deviceId, command, params) {
    const device = this.devices.find(d => d.id === deviceId);
    if (!device) throw new Error(`Lutron device not found: ${deviceId}`);

    let level;
    switch (command) {
      case 'turn_on':
        level = params?.brightness ?? 100;
        break;
      case 'turn_off':
        level = 0;
        break;
      case 'set_brightness':
        level = Math.max(0, Math.min(100, params.brightness));
        break;
      default:
        throw new Error(`Unknown Lutron command: ${command}`);
    }

    // Send LEAP command to set zone level
    const msg = JSON.stringify({
      CommuniqueType: 'CreateRequest',
      Header: { Url: `${device._zoneHref}/commandprocessor` },
      Body: {
        Command: {
          CommandType: 'GoToLevel',
          Parameter: [{ Type: 'Level', Value: level }],
        },
      },
    }) + '\r\n';

    this.client.write(msg);

    const newState = { on: level > 0, brightness: level };
    device.state = newState;
    return { state: newState };
  }

  subscribe(callback) {
    this.on('deviceUpdate', callback);
    return () => this.off('deviceUpdate', callback);
  }

  async disconnect() {
    if (this.client) {
      this.client.destroy();
      this.connected = false;
    }
  }
}

// ============================================
// PAIRING UTILITY
// ============================================
async function pairWithBridge() {
  const net = require('net');
  const crypto = require('crypto');

  console.log('\n=== Lutron Smart Bridge Pro Pairing ===\n');
  console.log('1. Make sure your Smart Bridge Pro is on your network');
  console.log('2. Press and hold the small button on the back for 10 seconds');
  console.log('3. LEDs should start flashing\n');

  // Step 1: Discover bridge via mDNS or manual IP
  const bridgeIp = process.argv[3] || process.env.LUTRON_BRIDGE_IP;
  if (!bridgeIp) {
    console.log('Usage: node integrations/lutron.js --pair <bridge-ip>');
    console.log('Example: node integrations/lutron.js --pair 192.168.1.100');
    process.exit(1);
  }

  console.log(`Connecting to bridge at ${bridgeIp}...`);

  // Step 2: Generate a self-signed cert for pairing
  if (!fs.existsSync(CERT_DIR)) fs.mkdirSync(CERT_DIR, { recursive: true });

  // Generate key pair
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });

  // Create a self-signed certificate (simplified — in production use proper CSR flow)
  // The actual Lutron pairing uses their specific CSR signing flow
  console.log('\nGenerated key pair.');
  console.log('For full pairing, you need to:');
  console.log('  1. Connect to bridge on port 8083 (pairing port)');
  console.log('  2. Send CSR to bridge for signing');
  console.log('  3. Bridge returns signed certificate\n');

  // Connect to pairing port
  try {
    const pairingClient = tls.connect({
      host: bridgeIp,
      port: 8083,
      rejectUnauthorized: false,
    }, () => {
      console.log('Connected to pairing port!');

      // Send pairing request
      const pairMsg = JSON.stringify({
        CommuniqueType: 'CreateRequest',
        Header: { Url: '/pair' },
        Body: {
          PairingRequest: {
            DeviceUID: `home-command-${Date.now()}`,
            AppType: 'Application',
          },
        },
      }) + '\r\n';

      pairingClient.write(pairMsg);
    });

    pairingClient.on('data', (data) => {
      const response = data.toString();
      console.log('Bridge response:', response);

      try {
        const parsed = JSON.parse(response.trim());
        if (parsed.Body?.SignedCertificate) {
          // Save the signed certificate
          fs.writeFileSync(path.join(CERT_DIR, 'lutron.pem'), parsed.Body.SignedCertificate);
          fs.writeFileSync(path.join(CERT_DIR, 'lutron-key.pem'), privateKey);
          console.log('\nCertificates saved to server/certs/');
          console.log('Add to your .env: LUTRON_BRIDGE_IP=' + bridgeIp);
          console.log('\nPairing complete!');
        }
      } catch (e) {
        // Continue receiving data
      }
    });

    pairingClient.on('error', (err) => {
      console.error('Pairing error:', err.message);
      console.log('\nMake sure:');
      console.log('  - Bridge button is pressed (LEDs flashing)');
      console.log('  - IP address is correct');
      console.log('  - You have a Smart Bridge PRO (not regular)');
    });
  } catch (err) {
    console.error('Failed to connect:', err.message);
  }
}

// Run pairing if called directly
if (require.main === module && process.argv.includes('--pair')) {
  pairWithBridge();
}

module.exports = LutronCaseta;
