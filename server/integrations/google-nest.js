/**
 * GOOGLE NEST / HOME INTEGRATION
 *
 * Uses Google Device Access API (Smart Device Management) for Nest thermostats,
 * cameras, and doorbells. Also uses Google Home API for network/mesh info.
 *
 * Setup steps:
 * 1. Go to https://console.nest.google.com/device-access and create a project ($5 one-time)
 * 2. Create OAuth2 credentials in Google Cloud Console
 * 3. Set redirect URI to http://localhost:3001/api/integrations/google/callback
 * 4. Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_PROJECT_ID to .env
 * 5. Visit http://localhost:3001/api/integrations/google/auth to start OAuth flow
 */

const { EventEmitter } = require('events');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SDM_API_URL = 'https://smartdevicemanagement.googleapis.com/v1';

class GoogleNestIntegration extends EventEmitter {
  constructor() {
    super();
    this.id = 'google-nest';
    this.name = 'Google Nest';
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiry = null;
    this.projectId = null;
    this.devices = [];
    this.connected = false;
    this.pollInterval = null;
  }

  async initialize(config) {
    this.clientId = config.clientId || process.env.GOOGLE_CLIENT_ID;
    this.clientSecret = config.clientSecret || process.env.GOOGLE_CLIENT_SECRET;
    this.projectId = config.projectId || process.env.GOOGLE_PROJECT_ID;
    this.redirectUri = config.redirectUri || process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/api/integrations/google/callback';

    if (!this.clientId || !this.clientSecret || !this.projectId) {
      console.log('[Google Nest] Missing credentials. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_PROJECT_ID in .env');
      return;
    }

    if (config.refreshToken || process.env.GOOGLE_REFRESH_TOKEN) {
      this.refreshToken = config.refreshToken || process.env.GOOGLE_REFRESH_TOKEN;
      await this._refreshAccessToken();
      await this._loadDevices();
      this._startPolling();
    }
  }

  getAuthUrl() {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/sdm.service',
      access_type: 'offline',
      prompt: 'consent',
    });
    return `${GOOGLE_AUTH_URL}?${params}`;
  }

  async handleCallback(code) {
    const fetch = (await import('node-fetch')).default;

    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: this.redirectUri,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Google token exchange failed: ${err}`);
    }

    const tokens = await response.json();
    this.accessToken = tokens.access_token;
    this.refreshToken = tokens.refresh_token;
    this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);
    this.connected = true;

    console.log('[Google Nest] OAuth complete. Refresh token:', this.refreshToken);
    console.log('[Google Nest] Add to .env: GOOGLE_REFRESH_TOKEN=' + this.refreshToken);

    await this._loadDevices();
    this._startPolling();
    return { refreshToken: this.refreshToken, deviceCount: this.devices.length };
  }

  async _refreshAccessToken() {
    const fetch = (await import('node-fetch')).default;

    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    if (!response.ok) {
      this.connected = false;
      throw new Error('Google token refresh failed. Re-authenticate at /api/integrations/google/auth');
    }

    const tokens = await response.json();
    this.accessToken = tokens.access_token;
    this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);
    this.connected = true;
  }

  async _apiRequest(endpoint, method = 'GET', body = null) {
    if (this.tokenExpiry && Date.now() > this.tokenExpiry - 60000) {
      await this._refreshAccessToken();
    }

    const fetch = (await import('node-fetch')).default;
    const options = {
      method,
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
    };
    if (body) options.body = JSON.stringify(body);

    const response = await fetch(`${SDM_API_URL}${endpoint}`, options);
    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Google SDM API error (${response.status}): ${err}`);
    }
    return response.json();
  }

  async _loadDevices() {
    const data = await this._apiRequest(`/enterprises/${this.projectId}/devices`);
    const sdmDevices = data.devices || [];

    this.devices = sdmDevices.map(d => {
      const traits = d.traits || {};
      const deviceType = d.type;
      const name = traits['sdm.devices.traits.Info']?.customName || d.parentRelations?.[0]?.displayName || 'Nest Device';

      // Determine our device type
      let type = 'other';
      const capabilities = [];
      const state = {};

      if (deviceType.includes('THERMOSTAT')) {
        type = 'thermostat';
        capabilities.push('temperature', 'humidity', 'hvac_mode', 'fan');

        const tempTrait = traits['sdm.devices.traits.Temperature'];
        const hvacTrait = traits['sdm.devices.traits.ThermostatHvac'];
        const modeTrait = traits['sdm.devices.traits.ThermostatMode'];
        const setpointTrait = traits['sdm.devices.traits.ThermostatTemperatureSetpoint'];
        const humidityTrait = traits['sdm.devices.traits.Humidity'];

        state.currentTemp = tempTrait?.ambientTemperatureCelsius
          ? Math.round(tempTrait.ambientTemperatureCelsius * 9/5 + 32) // Convert C to F
          : null;
        state.targetTemp = setpointTrait?.heatCelsius
          ? Math.round(setpointTrait.heatCelsius * 9/5 + 32)
          : setpointTrait?.coolCelsius
          ? Math.round(setpointTrait.coolCelsius * 9/5 + 32)
          : null;
        state.humidity = humidityTrait?.ambientHumidityPercent ?? null;
        state.hvacMode = modeTrait?.mode || 'OFF'; // HEAT, COOL, HEATCOOL, OFF
        state.hvacStatus = hvacTrait?.status || 'OFF'; // HEATING, COOLING, OFF
      }

      if (deviceType.includes('CAMERA') || deviceType.includes('DOORBELL')) {
        type = 'camera';
        capabilities.push('stream', 'motion_detect');
        if (deviceType.includes('DOORBELL')) capabilities.push('doorbell');

        state.streaming = false;
        state.motionDetected = false;
      }

      if (deviceType.includes('DISPLAY')) {
        type = 'other';
        capabilities.push('display');
      }

      return {
        id: `google-${d.name.split('/').pop()}`,
        integrationId: 'google-nest',
        name,
        type,
        room: d.parentRelations?.[0]?.displayName || 'Unknown',
        online: traits['sdm.devices.traits.Connectivity']?.status === 'ONLINE',
        capabilities,
        state,
        _sdmName: d.name, // Full SDM device path
      };
    });

    console.log(`[Google Nest] Loaded ${this.devices.length} devices`);
    return this.devices;
  }

  _startPolling() {
    // Poll every 60 seconds for state changes (SDM doesn't have great push support)
    if (this.pollInterval) clearInterval(this.pollInterval);
    this.pollInterval = setInterval(async () => {
      try {
        const oldStates = new Map(this.devices.map(d => [d.id, JSON.stringify(d.state)]));
        await this._loadDevices();
        // Emit updates for changed devices
        for (const device of this.devices) {
          if (oldStates.get(device.id) !== JSON.stringify(device.state)) {
            this.emit('deviceUpdate', { deviceId: device.id, state: device.state });
          }
        }
      } catch (err) {
        console.error('[Google Nest] Poll error:', err.message);
      }
    }, 60000);
  }

  async getDevices() {
    return this.devices;
  }

  async getDeviceState(deviceId) {
    const device = this.devices.find(d => d.id === deviceId);
    if (!device) return {};

    // Fetch fresh state from API
    const data = await this._apiRequest(`/${device._sdmName}`);
    const traits = data.traits || {};

    if (device.type === 'thermostat') {
      const tempTrait = traits['sdm.devices.traits.Temperature'];
      const setpointTrait = traits['sdm.devices.traits.ThermostatTemperatureSetpoint'];
      const modeTrait = traits['sdm.devices.traits.ThermostatMode'];
      const hvacTrait = traits['sdm.devices.traits.ThermostatHvac'];
      const humidityTrait = traits['sdm.devices.traits.Humidity'];

      device.state = {
        currentTemp: tempTrait?.ambientTemperatureCelsius
          ? Math.round(tempTrait.ambientTemperatureCelsius * 9/5 + 32)
          : device.state.currentTemp,
        targetTemp: setpointTrait?.heatCelsius
          ? Math.round(setpointTrait.heatCelsius * 9/5 + 32)
          : device.state.targetTemp,
        humidity: humidityTrait?.ambientHumidityPercent ?? device.state.humidity,
        hvacMode: modeTrait?.mode || device.state.hvacMode,
        hvacStatus: hvacTrait?.status || device.state.hvacStatus,
      };
    }

    return device.state;
  }

  async executeCommand(deviceId, command, params) {
    const device = this.devices.find(d => d.id === deviceId);
    if (!device) throw new Error(`Google Nest device not found: ${deviceId}`);

    switch (command) {
      case 'set_temperature': {
        const tempC = (params.temperature - 32) * 5/9; // Convert F to C
        const mode = device.state.hvacMode;

        let trait, body;
        if (mode === 'HEAT') {
          trait = 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetHeat';
          body = { heatCelsius: tempC };
        } else if (mode === 'COOL') {
          trait = 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetCool';
          body = { coolCelsius: tempC };
        } else if (mode === 'HEATCOOL') {
          trait = 'sdm.devices.commands.ThermostatTemperatureSetpoint.SetRange';
          body = { heatCelsius: tempC - 1.5, coolCelsius: tempC + 1.5 };
        } else {
          throw new Error('Thermostat is off. Set a mode first.');
        }

        await this._apiRequest(`/${device._sdmName}:executeCommand`, 'POST', {
          command: trait,
          params: body,
        });

        device.state.targetTemp = params.temperature;
        return { state: { targetTemp: params.temperature } };
      }

      case 'set_mode': {
        const modeMap = { auto: 'HEATCOOL', cool: 'COOL', heat: 'HEAT', off: 'OFF' };
        const sdmMode = modeMap[params.mode] || params.mode;

        await this._apiRequest(`/${device._sdmName}:executeCommand`, 'POST', {
          command: 'sdm.devices.commands.ThermostatMode.SetMode',
          params: { mode: sdmMode },
        });

        device.state.hvacMode = sdmMode;
        return { state: { hvacMode: sdmMode } };
      }

      case 'set_fan': {
        await this._apiRequest(`/${device._sdmName}:executeCommand`, 'POST', {
          command: 'sdm.devices.commands.Fan.SetTimer',
          params: {
            timerMode: params.on ? 'ON' : 'OFF',
            duration: params.duration || '1800s',
          },
        });
        return { state: { fanOn: params.on } };
      }

      case 'get_stream': {
        const result = await this._apiRequest(`/${device._sdmName}:executeCommand`, 'POST', {
          command: 'sdm.devices.commands.CameraLiveStream.GenerateRtspStream',
          params: {},
        });
        return {
          state: { streaming: true },
          streamUrl: result.results?.streamUrls?.rtspUrl,
          streamToken: result.results?.streamToken,
          expiresAt: result.results?.expiresAt,
        };
      }

      default:
        throw new Error(`Unknown Google Nest command: ${command}`);
    }
  }

  subscribe(callback) {
    this.on('deviceUpdate', callback);
    return () => this.off('deviceUpdate', callback);
  }

  async disconnect() {
    if (this.pollInterval) clearInterval(this.pollInterval);
    this.connected = false;
    this.accessToken = null;
  }
}

module.exports = GoogleNestIntegration;
