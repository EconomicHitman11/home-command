/**
 * HOME COMMAND - Backend API Server
 *
 * Architecture:
 * - Express REST API for device control
 * - WebSocket server for real-time device status updates
 * - Modular integration system (each vendor is a plugin)
 * - JWT auth with role-based access control
 *
 * In production, this would be deployed to a cloud service (Railway, Render, Fly.io)
 * and would maintain persistent connections to each vendor's API.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');
const http = require('http');

const app = express();
const server = http.createServer(app);

// ============================================
// CONFIGURATION
// ============================================
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000').split(',');

app.use(cors({ origin: ALLOWED_ORIGINS, credentials: true }));
app.use(express.json());

// ============================================
// IN-MEMORY STORE (use a real DB in production)
// ============================================
const users = [
  {
    id: '1',
    username: 'admin',
    passwordHash: bcrypt.hashSync('admin123', 10),
    role: 'owner',    // owner | admin | member | guest
    name: 'Andrew',
  },
];

// Device state cache (populated by integrations)
const deviceState = new Map();

// ============================================
// AUTH MIDDLEWARE
// ============================================
function authenticate(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

// ============================================
// AUTH ROUTES
// ============================================
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const user = users.find(u => u.username === username);
  if (!user || !bcrypt.compareSync(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role, name: user.name },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  res.json({ token, user: { id: user.id, name: user.name, role: user.role } });
});

app.post('/api/auth/refresh', authenticate, (req, res) => {
  const token = jwt.sign(
    { id: req.user.id, username: req.user.username, role: req.user.role, name: req.user.name },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
  res.json({ token });
});

// ============================================
// INTEGRATION PLUGIN SYSTEM
// ============================================

/**
 * Each integration implements this interface:
 *
 * {
 *   id: string,
 *   name: string,
 *   initialize: async (config) => void,
 *   getDevices: async () => Device[],
 *   getDeviceState: async (deviceId) => DeviceState,
 *   executeCommand: async (deviceId, command, params) => Result,
 *   subscribe: (callback) => unsubscribe,  // real-time updates
 *   disconnect: async () => void,
 * }
 *
 * Device = {
 *   id: string,
 *   integrationId: string,
 *   name: string,
 *   type: 'camera' | 'light' | 'speaker' | 'tv' | 'thermostat' | 'alarm' | 'baby_monitor' | 'network' | 'other',
 *   room: string,
 *   online: boolean,
 *   capabilities: string[],  // e.g. ['on_off', 'brightness', 'color', 'stream']
 *   state: object,           // device-specific state
 * }
 */

class IntegrationRegistry {
  constructor() {
    this.integrations = new Map();
    this.devices = new Map();
  }

  register(integration) {
    this.integrations.set(integration.id, integration);
    console.log(`[Integration] Registered: ${integration.name}`);
  }

  async initialize(integrationId, config) {
    const integration = this.integrations.get(integrationId);
    if (!integration) throw new Error(`Integration not found: ${integrationId}`);

    await integration.initialize(config);
    const devices = await integration.getDevices();
    devices.forEach(d => this.devices.set(d.id, { ...d, integrationId }));

    console.log(`[Integration] ${integration.name}: ${devices.length} devices loaded`);
    return devices;
  }

  getAllDevices() {
    return Array.from(this.devices.values());
  }

  getDevicesByType(type) {
    return this.getAllDevices().filter(d => d.type === type);
  }

  getDevicesByIntegration(integrationId) {
    return this.getAllDevices().filter(d => d.integrationId === integrationId);
  }

  async executeCommand(deviceId, command, params) {
    const device = this.devices.get(deviceId);
    if (!device) throw new Error(`Device not found: ${deviceId}`);

    const integration = this.integrations.get(device.integrationId);
    const result = await integration.executeCommand(deviceId, command, params);

    // Update local cache
    if (result.state) {
      device.state = { ...device.state, ...result.state };
    }

    return result;
  }
}

const registry = new IntegrationRegistry();

// ============================================
// EXAMPLE INTEGRATION: Ring Cameras
// ============================================
// NOTE: In production, this would use the Ring API (unofficial)
// or Home Assistant's Ring integration as a bridge

const ringIntegration = {
  id: 'ring',
  name: 'Ring',
  config: null,

  async initialize(config) {
    this.config = config;
    // In production: authenticate with Ring API
    // const ringApi = new RingApi({ refreshToken: config.refreshToken });
  },

  async getDevices() {
    // In production: return ringApi.getCameras()
    return [
      { id: 'ring-front', name: 'Front Door', type: 'camera', room: 'Exterior', online: true,
        capabilities: ['stream', 'motion_detect', 'two_way_audio', 'siren', 'light'],
        state: { recording: true, motionDetected: false, lightOn: false } },
      { id: 'ring-back', name: 'Backyard', type: 'camera', room: 'Exterior', online: true,
        capabilities: ['stream', 'motion_detect', 'siren'],
        state: { recording: true, motionDetected: false } },
      { id: 'ring-garage', name: 'Garage', type: 'camera', room: 'Exterior', online: true,
        capabilities: ['stream', 'motion_detect'],
        state: { recording: false, motionDetected: false } },
      { id: 'ring-drive', name: 'Driveway', type: 'camera', room: 'Exterior', online: false,
        capabilities: ['stream', 'motion_detect'],
        state: { recording: false, motionDetected: false } },
    ];
  },

  async getDeviceState(deviceId) {
    return this.devices?.find(d => d.id === deviceId)?.state || {};
  },

  async executeCommand(deviceId, command, params) {
    // In production: call Ring API
    console.log(`[Ring] ${command} on ${deviceId}`, params);
    switch (command) {
      case 'start_stream': return { state: { streaming: true }, streamUrl: 'wss://stream.ring.com/...' };
      case 'stop_stream': return { state: { streaming: false } };
      case 'toggle_light': return { state: { lightOn: params?.on ?? true } };
      case 'trigger_siren': return { state: { sirenActive: true } };
      default: return { error: 'Unknown command' };
    }
  },

  subscribe(callback) {
    // In production: listen to Ring WebSocket events
    return () => {};
  },

  async disconnect() {},
};

// ============================================
// EXAMPLE INTEGRATION: Lutron Caseta
// ============================================
const lutronIntegration = {
  id: 'lutron',
  name: 'Lutron Caseta',

  async initialize(config) {
    // In production: connect to Lutron Smart Bridge Pro via LEAP protocol
    // const bridge = new LutronBridge({ host: config.bridgeIp, cert: config.cert });
  },

  async getDevices() {
    return [
      { id: 'lutron-living', name: 'Living Room', type: 'light', room: 'Main', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: true, brightness: 80 } },
      { id: 'lutron-kitchen', name: 'Kitchen', type: 'light', room: 'Main', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: true, brightness: 100 } },
      { id: 'lutron-master', name: 'Master Bedroom', type: 'light', room: 'Upstairs', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: false, brightness: 0 } },
      { id: 'lutron-office', name: 'Office', type: 'light', room: 'Main', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: true, brightness: 60 } },
      { id: 'lutron-nursery', name: 'Nursery', type: 'light', room: 'Upstairs', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: false, brightness: 0 } },
      { id: 'lutron-patio', name: 'Patio', type: 'light', room: 'Exterior', online: true,
        capabilities: ['on_off', 'brightness'],
        state: { on: true, brightness: 40 } },
    ];
  },

  async executeCommand(deviceId, command, params) {
    console.log(`[Lutron] ${command} on ${deviceId}`, params);
    switch (command) {
      case 'turn_on': return { state: { on: true, brightness: params?.brightness ?? 80 } };
      case 'turn_off': return { state: { on: false, brightness: 0 } };
      case 'set_brightness': return { state: { brightness: params.brightness } };
      default: return { error: 'Unknown command' };
    }
  },

  subscribe(callback) { return () => {}; },
  async disconnect() {},
};

// ============================================
// EXAMPLE INTEGRATION: Sonos
// ============================================
const sonosIntegration = {
  id: 'sonos',
  name: 'Sonos',

  async initialize(config) {
    // In production: use Sonos Control API (cloud) or local UPNP discovery
    // const sonos = new SonosManager();
    // await sonos.InitializeWithDiscovery();
  },

  async getDevices() {
    return [
      { id: 'sonos-living', name: 'Living Room', type: 'speaker', room: 'Main', online: true,
        capabilities: ['play_pause', 'volume', 'next_prev', 'group', 'source_select'],
        state: { playing: true, volume: 35, track: 'Lo-Fi Beats', artist: 'Various', source: 'Spotify' } },
      { id: 'sonos-kitchen', name: 'Kitchen', type: 'speaker', room: 'Main', online: true,
        capabilities: ['play_pause', 'volume', 'next_prev', 'group'],
        state: { playing: false, volume: 20, track: '', artist: '', source: '' } },
      { id: 'sonos-master', name: 'Master Bedroom', type: 'speaker', room: 'Upstairs', online: true,
        capabilities: ['play_pause', 'volume', 'next_prev', 'group'],
        state: { playing: false, volume: 15, track: '', artist: '', source: '' } },
      { id: 'sonos-office', name: 'Office', type: 'speaker', room: 'Main', online: true,
        capabilities: ['play_pause', 'volume', 'next_prev', 'group'],
        state: { playing: true, volume: 25, track: 'Focus Playlist', artist: 'Various', source: 'Apple Music' } },
    ];
  },

  async executeCommand(deviceId, command, params) {
    console.log(`[Sonos] ${command} on ${deviceId}`, params);
    switch (command) {
      case 'play': return { state: { playing: true } };
      case 'pause': return { state: { playing: false } };
      case 'set_volume': return { state: { volume: params.volume } };
      case 'next': return { state: {} };
      case 'previous': return { state: {} };
      case 'group': return { state: { groupedWith: params.targetDeviceId } };
      default: return { error: 'Unknown command' };
    }
  },

  subscribe(callback) { return () => {}; },
  async disconnect() {},
};

// Register all integrations
registry.register(ringIntegration);
registry.register(lutronIntegration);
registry.register(sonosIntegration);

// ============================================
// API ROUTES
// ============================================

// Get all devices
app.get('/api/devices', authenticate, (req, res) => {
  const devices = registry.getAllDevices();
  res.json({ devices });
});

// Get devices by type
app.get('/api/devices/type/:type', authenticate, (req, res) => {
  const devices = registry.getDevicesByType(req.params.type);
  res.json({ devices });
});

// Get devices by integration
app.get('/api/devices/integration/:id', authenticate, (req, res) => {
  const devices = registry.getDevicesByIntegration(req.params.id);
  res.json({ devices });
});

// Execute command on a device
app.post('/api/devices/:id/command', authenticate, async (req, res) => {
  try {
    const { command, params } = req.body;
    const result = await registry.executeCommand(req.params.id, command, params);

    // Broadcast state change to all WebSocket clients
    broadcastDeviceUpdate(req.params.id, result.state);

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Get integrations
app.get('/api/integrations', authenticate, (req, res) => {
  const integrations = Array.from(registry.integrations.values()).map(i => ({
    id: i.id,
    name: i.name,
    deviceCount: registry.getDevicesByIntegration(i.id).length,
  }));
  res.json({ integrations });
});

// Scenes
app.post('/api/scenes/:sceneId/activate', authenticate, async (req, res) => {
  // In production: execute a batch of device commands
  const sceneId = req.params.sceneId;
  console.log(`[Scenes] Activating: ${sceneId}`);
  res.json({ success: true, scene: sceneId });
});

// User management (owner only)
app.get('/api/users', authenticate, requireRole('owner', 'admin'), (req, res) => {
  res.json({ users: users.map(u => ({ id: u.id, username: u.username, role: u.role, name: u.name })) });
});

app.post('/api/users', authenticate, requireRole('owner'), async (req, res) => {
  const { username, password, role, name } = req.body;
  const id = String(users.length + 1);
  const passwordHash = bcrypt.hashSync(password, 10);
  users.push({ id, username, passwordHash, role: role || 'member', name });
  res.json({ user: { id, username, role, name } });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    integrations: registry.integrations.size,
    devices: registry.getAllDevices().length,
    uptime: process.uptime(),
  });
});

// ============================================
// WEBSOCKET - Real-time device updates
// ============================================
const wss = new WebSocketServer({ server, path: '/ws' });

const wsClients = new Set();

wss.on('connection', (ws, req) => {
  // Verify JWT from query param
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');

  try {
    jwt.verify(token, JWT_SECRET);
  } catch {
    ws.close(4001, 'Unauthorized');
    return;
  }

  wsClients.add(ws);
  console.log(`[WS] Client connected (${wsClients.size} total)`);

  ws.on('close', () => {
    wsClients.delete(ws);
    console.log(`[WS] Client disconnected (${wsClients.size} total)`);
  });

  // Send current state on connect
  ws.send(JSON.stringify({
    type: 'init',
    devices: registry.getAllDevices(),
  }));
});

function broadcastDeviceUpdate(deviceId, state) {
  const message = JSON.stringify({ type: 'device_update', deviceId, state, timestamp: Date.now() });
  wsClients.forEach(ws => {
    if (ws.readyState === 1) ws.send(message);
  });
}

// ============================================
// START SERVER
// ============================================
server.listen(PORT, async () => {
  console.log(`\n🏠 Home Command Server running on port ${PORT}`);
  console.log(`   API: http://localhost:${PORT}/api`);
  console.log(`   WS:  ws://localhost:${PORT}/ws\n`);

  // Initialize integrations with configs
  // In production, configs would come from encrypted storage
  try {
    await registry.initialize('ring', { refreshToken: 'ring-token-here' });
    await registry.initialize('lutron', { bridgeIp: '192.168.1.100' });
    await registry.initialize('sonos', {});
    console.log(`\n✅ All integrations initialized. ${registry.getAllDevices().length} devices ready.\n`);
  } catch (err) {
    console.error('Integration initialization error:', err);
  }
});
