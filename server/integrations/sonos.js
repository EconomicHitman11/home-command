/**
 * SONOS INTEGRATION
 *
 * Uses the Sonos Control API (cloud-based OAuth2).
 *
 * Setup steps:
 * 1. Create an app at https://developer.sonos.com
 * 2. Set redirect URI to http://localhost:3001/api/integrations/sonos/callback
 * 3. Add SONOS_CLIENT_ID and SONOS_CLIENT_SECRET to .env
 * 4. Visit http://localhost:3001/api/integrations/sonos/auth to start OAuth flow
 */

const { EventEmitter } = require('events');

const SONOS_AUTH_URL = 'https://api.sonos.com/login/v3/oauth';
const SONOS_TOKEN_URL = 'https://api.sonos.com/login/v3/oauth/access';
const SONOS_API_URL = 'https://api.ws.sonos.com/control/api/v1';

class SonosIntegration extends EventEmitter {
  constructor() {
    super();
    this.id = 'sonos';
    this.name = 'Sonos';
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiry = null;
    this.households = [];
    this.groups = [];
    this.devices = [];
    this.connected = false;
  }

  async initialize(config) {
    this.clientId = config.clientId || process.env.SONOS_CLIENT_ID;
    this.clientSecret = config.clientSecret || process.env.SONOS_CLIENT_SECRET;
    this.redirectUri = config.redirectUri || process.env.SONOS_REDIRECT_URI || 'http://localhost:3001/api/integrations/sonos/callback';

    if (!this.clientId || !this.clientSecret) {
      console.log('[Sonos] No credentials configured. Visit /api/integrations/sonos/auth after setting SONOS_CLIENT_ID and SONOS_CLIENT_SECRET in .env');
      return;
    }

    // If we have a stored refresh token, use it
    if (config.refreshToken || process.env.SONOS_REFRESH_TOKEN) {
      this.refreshToken = config.refreshToken || process.env.SONOS_REFRESH_TOKEN;
      await this._refreshAccessToken();
      await this._loadDevices();
    }
  }

  getAuthUrl() {
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      state: 'sonos-auth-' + Date.now(),
      scope: 'playback-control-all',
      redirect_uri: this.redirectUri,
    });
    return `${SONOS_AUTH_URL}?${params}`;
  }

  async handleCallback(code) {
    const fetch = (await import('node-fetch')).default;
    const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');

    const response = await fetch(SONOS_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Sonos token exchange failed: ${err}`);
    }

    const tokens = await response.json();
    this.accessToken = tokens.access_token;
    this.refreshToken = tokens.refresh_token;
    this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);
    this.connected = true;

    console.log('[Sonos] OAuth complete. Refresh token:', this.refreshToken);
    console.log('[Sonos] Add to .env: SONOS_REFRESH_TOKEN=' + this.refreshToken);

    await this._loadDevices();
    return { refreshToken: this.refreshToken, deviceCount: this.devices.length };
  }

  async _refreshAccessToken() {
    const fetch = (await import('node-fetch')).default;
    const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');

    const response = await fetch(SONOS_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
      }),
    });

    if (!response.ok) {
      this.connected = false;
      throw new Error('Sonos token refresh failed. Re-authenticate at /api/integrations/sonos/auth');
    }

    const tokens = await response.json();
    this.accessToken = tokens.access_token;
    if (tokens.refresh_token) this.refreshToken = tokens.refresh_token;
    this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);
    this.connected = true;
  }

  async _apiRequest(endpoint, method = 'GET', body = null) {
    // Auto-refresh token if expired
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

    const response = await fetch(`${SONOS_API_URL}${endpoint}`, options);
    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Sonos API error (${response.status}): ${err}`);
    }
    return response.json();
  }

  async _loadDevices() {
    // Get households
    const householdsData = await this._apiRequest('/households');
    this.households = householdsData.households || [];

    this.devices = [];

    for (const household of this.households) {
      // Get groups (rooms) for this household
      const groupsData = await this._apiRequest(`/households/${household.id}/groups`);
      this.groups = groupsData.groups || [];
      const players = groupsData.players || [];

      for (const player of players) {
        // Get playback state for the group this player belongs to
        const group = this.groups.find(g => g.playerIds?.includes(player.id));
        let playbackState = {};

        if (group) {
          try {
            playbackState = await this._apiRequest(`/groups/${group.id}/playback`);
          } catch (e) {
            // Group may not be playing
          }
        }

        this.devices.push({
          id: `sonos-${player.id}`,
          integrationId: 'sonos',
          name: player.name,
          type: 'speaker',
          room: player.name, // Sonos names rooms by speaker name
          online: player.apiVersion ? true : false,
          capabilities: ['play_pause', 'volume', 'next_prev', 'group', 'source_select'],
          state: {
            playing: playbackState.playbackState === 'PLAYBACK_STATE_PLAYING',
            volume: 30, // Will be updated by volume subscription
            track: playbackState.currentItem?.track?.name || '',
            artist: playbackState.currentItem?.track?.artist?.name || '',
            source: playbackState.currentItem?.track?.service?.name || '',
          },
          _sonosPlayerId: player.id,
          _sonosGroupId: group?.id,
          _sonosHouseholdId: household.id,
        });
      }
    }

    console.log(`[Sonos] Loaded ${this.devices.length} speakers across ${this.households.length} household(s)`);
    return this.devices;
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
    if (!device) throw new Error(`Sonos device not found: ${deviceId}`);

    const groupId = device._sonosGroupId;
    if (!groupId) throw new Error('Device not in a group');

    switch (command) {
      case 'play':
        await this._apiRequest(`/groups/${groupId}/playback/play`, 'POST');
        device.state.playing = true;
        return { state: { playing: true } };

      case 'pause':
        await this._apiRequest(`/groups/${groupId}/playback/pause`, 'POST');
        device.state.playing = false;
        return { state: { playing: false } };

      case 'next':
        await this._apiRequest(`/groups/${groupId}/playback/skipToNextTrack`, 'POST');
        return { state: {} };

      case 'previous':
        await this._apiRequest(`/groups/${groupId}/playback/skipToPreviousTrack`, 'POST');
        return { state: {} };

      case 'set_volume':
        await this._apiRequest(`/groups/${groupId}/groupVolume`, 'POST', {
          volume: Math.max(0, Math.min(100, params.volume)),
        });
        device.state.volume = params.volume;
        return { state: { volume: params.volume } };

      case 'toggle_playback':
        await this._apiRequest(`/groups/${groupId}/playback/togglePlayPause`, 'POST');
        device.state.playing = !device.state.playing;
        return { state: { playing: device.state.playing } };

      default:
        throw new Error(`Unknown Sonos command: ${command}`);
    }
  }

  subscribe(callback) {
    this.on('deviceUpdate', callback);
    return () => this.off('deviceUpdate', callback);
  }

  async disconnect() {
    this.connected = false;
    this.accessToken = null;
  }
}

module.exports = SonosIntegration;
