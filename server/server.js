/**
 * HOME COMMAND - Backend API Server
 *
 * Architecture:
 * - Express REST API for device control
 * - WebSocket server for real-time device status updates
 * - Modular integration system (each vendor is a plugin)
 * - JWT auth with role-based access control
 * - OAuth2 callback routes for cloud integrations
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');
const http = require('http');

// Integration modules
const LutronCaseta = require('./integrations/lutron');
const SonosIntegration = require('./integrations/sonos');
const RingIntegration = require('./integrations/ring');
const GoogleNestIntegration = require('./integrations/google-nest');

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
    role: 'owner',
    name: 'Andrew',
  },
];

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
// INTEGRATION REGISTRY
// ============================================
class IntegrationRegistry {
  constructor() {
    this.integrations = new Map();
    this.devices = new Map();
  }

  register(integration) {
    this.integrations.set(integration.id, integration);
    console.log(`[Registry] Registered: ${integration.name}`);
  }

  async initialize(integrationId, config) {
    const integration = this.integrations.get(integrationId);
    if (!integration) throw new Error(`Integration not found: ${integrationId}`);

    await integration.initialize(config);

    // Subscribe to real-time device updates
    if (integration.subscribe) {
      integration.subscribe(({ deviceId, state }) => {
        const device = this.devices.get(deviceId);
        if (device) {
          device.state = { ...device.state, ...state };
          broadcastDeviceUpdate(deviceId, device.state);
        }
      });
    }

    const devices = await integration.getDevices();
    devices.forEach(d => this.devices.set(d.id, { ...d, integrationId }));

    console.log(`[Registry] ${integration.name}: ${devices.length} devices loaded`);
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

    if (result.state) {
      device.state = { ...device.state, ...result.state };
    }

    return result;
  }

  getIntegrationStatus() {
    return Array.from(this.integrations.values()).map(i => ({
      id: i.id,
      name: i.name,
      connected: i.connected || false,
      deviceCount: this.getDevicesByIntegration(i.id).length,
    }));
  }
}

const registry = new IntegrationRegistry();

// Create integration instances
const lutron = new LutronCaseta();
const sonos = new SonosIntegration();
const ring = new RingIntegration();
const googleNest = new GoogleNestIntegration();

// Register all integrations
registry.register(lutron);
registry.register(sonos);
registry.register(ring);
registry.register(googleNest);

// ============================================
// OAUTH CALLBACK ROUTES (no auth required - redirects from vendors)
// ============================================

// --- SONOS OAuth ---
app.get('/api/integrations/sonos/auth', (req, res) => {
  if (!sonos.clientId) {
    return res.status(400).json({
      error: 'Sonos not configured',
      setup: [
        '1. Create an app at https://developer.sonos.com',
        '2. Set redirect URI to http://localhost:3001/api/integrations/sonos/callback',
        '3. Add SONOS_CLIENT_ID and SONOS_CLIENT_SECRET to .env',
      ],
    });
  }
  res.redirect(sonos.getAuthUrl());
});

app.get('/api/integrations/sonos/callback', async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) return res.status(400).json({ error: 'No auth code received' });

    const result = await sonos.handleCallback(code);

    // Reload devices into registry
    const devices = await sonos.getDevices();
    devices.forEach(d => registry.devices.set(d.id, { ...d, integrationId: 'sonos' }));

    res.send(`
      <html><body style="background:#0b1012;color:#f3f0ec;font-family:monospace;padding:3rem;text-align:center;">
        <h2>Sonos Connected!</h2>
        <p>${result.deviceCount} speakers found</p>
        <p style="color:#d4cec6;font-size:12px;">Add to .env: SONOS_REFRESH_TOKEN=${result.refreshToken}</p>
        <br><a href="/" style="color:#f3f0ec;">Return to Dashboard</a>
      </body></html>
    `);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- GOOGLE NEST OAuth ---
app.get('/api/integrations/google/auth', (req, res) => {
  if (!googleNest.clientId) {
    return res.status(400).json({
      error: 'Google Nest not configured',
      setup: [
        '1. Create a project at https://console.nest.google.com/device-access ($5 one-time)',
        '2. Create OAuth2 credentials in Google Cloud Console',
        '3. Set redirect URI to http://localhost:3001/api/integrations/google/callback',
        '4. Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_PROJECT_ID to .env',
      ],
    });
  }
  res.redirect(googleNest.getAuthUrl());
});

app.get('/api/integrations/google/callback', async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) return res.status(400).json({ error: 'No auth code received' });

    const result = await googleNest.handleCallback(code);

    const devices = await googleNest.getDevices();
    devices.forEach(d => registry.devices.set(d.id, { ...d, integrationId: 'google-nest' }));

    res.send(`
      <html><body style="background:#0b1012;color:#f3f0ec;font-family:monospace;padding:3rem;text-align:center;">
        <h2>Google Nest Connected!</h2>
        <p>${result.deviceCount} devices found</p>
        <p style="color:#d4cec6;font-size:12px;">Add to .env: GOOGLE_REFRESH_TOKEN=${result.refreshToken}</p>
        <br><a href="/" style="color:#f3f0ec;">Return to Dashboard</a>
      </body></html>
    `);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// INTEGRATION MANAGEMENT ROUTES
// ============================================

// Get all integration statuses
app.get('/api/integrations', authenticate, (req, res) => {
  res.json({ integrations: registry.getIntegrationStatus() });
});

// Get setup instructions for an integration
app.get('/api/integrations/:id/setup', authenticate, (req, res) => {
  const setupGuides = {
    lutron: {
      name: 'Lutron Caseta',
      type: 'local',
      steps: [
        'Ensure you have a Lutron Smart Bridge Pro (not the regular Smart Bridge)',
        'Find your bridge IP in your router\'s device list',
        'Press the button on the back of the bridge for 10 seconds until LEDs flash',
        'Run: cd server && node integrations/lutron.js --pair <bridge-ip>',
        'Certificates will be saved to server/certs/',
        'Add LUTRON_BRIDGE_IP=<ip> to .env',
        'Restart the server',
      ],
      requirements: ['Smart Bridge Pro', 'Same local network'],
    },
    sonos: {
      name: 'Sonos',
      type: 'oauth',
      steps: [
        'Go to https://developer.sonos.com and create an account',
        'Create a new "Control Integration"',
        'Set redirect URI to http://localhost:3001/api/integrations/sonos/callback',
        'Copy Client ID and Client Secret to .env',
        'Restart server, then visit http://localhost:3001/api/integrations/sonos/auth',
        'Log in with your Sonos account and authorize',
        'Copy the SONOS_REFRESH_TOKEN from the success page to .env',
      ],
      requirements: ['Sonos developer account (free)'],
    },
    ring: {
      name: 'Ring',
      type: 'token',
      steps: [
        'Run: cd server && npm install ring-client-api',
        'Run: node integrations/ring.js --auth',
        'Enter your Ring email and password',
        'Approve the 2FA prompt on your phone',
        'Copy the RING_REFRESH_TOKEN to .env',
        'Restart the server',
      ],
      requirements: ['Ring account', 'ring-client-api npm package'],
      notes: 'Uses an unofficial API. Token may need to be refreshed periodically.',
    },
    'google-nest': {
      name: 'Google Nest',
      type: 'oauth',
      steps: [
        'Go to https://console.nest.google.com/device-access',
        'Create a new project ($5 one-time fee)',
        'Note your Project ID',
        'Go to Google Cloud Console and create OAuth2 credentials',
        'Set redirect URI to http://localhost:3001/api/integrations/google/callback',
        'Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_PROJECT_ID to .env',
        'Restart server, then visit http://localhost:3001/api/integrations/google/auth',
        'Log in and authorize access to your Nest devices',
        'Copy GOOGLE_REFRESH_TOKEN from success page to .env',
      ],
      requirements: ['Google Device Access project ($5)', 'Google Cloud project'],
    },
  };

  const guide = setupGuides[req.params.id];
  if (!guide) return res.status(404).json({ error: 'Integration not found' });
  res.json(guide);
});

// ============================================
// DEVICE API ROUTES
// ============================================

app.get('/api/devices', authenticate, (req, res) => {
  const devices = registry.getAllDevices();
  res.json({ devices });
});

app.get('/api/devices/type/:type', authenticate, (req, res) => {
  const devices = registry.getDevicesByType(req.params.type);
  res.json({ devices });
});

app.get('/api/devices/integration/:id', authenticate, (req, res) => {
  const devices = registry.getDevicesByIntegration(req.params.id);
  res.json({ devices });
});

app.post('/api/devices/:id/command', authenticate, async (req, res) => {
  try {
    const { command, params } = req.body;
    const result = await registry.executeCommand(req.params.id, command, params);
    broadcastDeviceUpdate(req.params.id, result.state);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Scenes
app.post('/api/scenes/:sceneId/activate', authenticate, async (req, res) => {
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
    integrations: registry.getIntegrationStatus(),
    totalDevices: registry.getAllDevices().length,
    uptime: process.uptime(),
  });
});

// ============================================
// WEBSOCKET - Real-time device updates
// ============================================
const wss = new WebSocketServer({ server, path: '/ws' });
const wsClients = new Set();

wss.on('connection', (ws, req) => {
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

  ws.send(JSON.stringify({
    type: 'init',
    devices: registry.getAllDevices(),
    integrations: registry.getIntegrationStatus(),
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
  console.log(`\n  Home Command Server running on port ${PORT}`);
  console.log(`  API: http://localhost:${PORT}/api`);
  console.log(`  WS:  ws://localhost:${PORT}/ws\n`);

  // Initialize integrations - each one fails gracefully if not configured
  const integrationConfigs = [
    { id: 'lutron', config: { bridgeIp: process.env.LUTRON_BRIDGE_IP } },
    { id: 'sonos', config: { refreshToken: process.env.SONOS_REFRESH_TOKEN } },
    { id: 'ring', config: { refreshToken: process.env.RING_REFRESH_TOKEN } },
    { id: 'google-nest', config: { refreshToken: process.env.GOOGLE_REFRESH_TOKEN } },
  ];

  let totalDevices = 0;
  for (const { id, config } of integrationConfigs) {
    try {
      const devices = await registry.initialize(id, config);
      totalDevices += devices?.length || 0;
    } catch (err) {
      console.log(`  [${id}] Not connected: ${err.message}`);
    }
  }

  console.log(`\n  ${totalDevices} devices ready.`);
  console.log(`  ${registry.getIntegrationStatus().filter(i => i.connected).length}/${registry.integrations.size} integrations connected.\n`);

  // Print setup hints for unconfigured integrations
  const disconnected = registry.getIntegrationStatus().filter(i => !i.connected);
  if (disconnected.length > 0) {
    console.log('  Setup needed for:');
    disconnected.forEach(i => {
      console.log(`    - ${i.name}: GET /api/integrations/${i.id}/setup`);
    });
    console.log('');
  }
});
