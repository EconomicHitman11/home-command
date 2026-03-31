# Home Command - Setup & Integration Guide

## Architecture Overview

```
┌──────────────────────────────────────────────────────────┐
│                    YOUR DEVICES                          │
│  iPad / iPhone / Computer (PWA in browser)               │
│                    ↕ HTTPS + WebSocket                   │
├──────────────────────────────────────────────────────────┤
│                HOME COMMAND SERVER                        │
│  Node.js + Express API + WebSocket                       │
│  JWT Auth │ Role-based access │ Plugin system            │
│                    ↕                                     │
├──────────────────────────────────────────────────────────┤
│              INTEGRATION PLUGINS                         │
│  Ring │ Lutron │ Sonos │ Apple TV │ Nanit │ Bay Alarm   │
│  Google Home │ Thermostat │ (your future devices)        │
└──────────────────────────────────────────────────────────┘
```

## Quick Start

1. Install Node.js 18+ on your computer
2. Navigate to the `server/` folder
3. Run `npm install`
4. Copy `.env.example` to `.env` and fill in your API keys
5. Run `npm start`
6. Open `index.html` in your browser

## Integration Status & Difficulty

| Device        | Vendor      | API Type            | Difficulty | Notes                                      |
|---------------|-------------|---------------------|------------|--------------------------------------------|
| Cameras       | Ring        | Unofficial REST     | Medium     | Use `ring-client-api` npm package          |
| Lights        | Lutron      | LEAP Protocol       | Medium     | Requires Smart Bridge Pro (not basic)      |
| Speakers      | Sonos       | Official Cloud API  | Easy       | Register at developer.sonos.com            |
| Apple TV      | Apple       | PyATV (Python)      | Medium     | No official API; use pyatv bridge          |
| Baby Monitor  | Nanit       | Unofficial REST     | Hard       | Reverse-engineered; may break on updates   |
| Alarm         | Bay Alarm   | Varies              | Hard       | Contact Bay Alarm for API access           |
| Network       | Google Home | Google Smart Home   | Medium     | OAuth2 through Google Cloud Console        |
| Thermostat    | Various     | Depends on brand    | Easy-Med   | Nest: Google API. Ecobee: Official API     |

## Recommended Approach: Home Assistant Bridge

Rather than connecting directly to each vendor API (which is fragile), I strongly recommend:

1. Install Home Assistant on a Raspberry Pi or Docker container
2. Configure each vendor integration in Home Assistant (they're mature and community-maintained)
3. Use Home Assistant's REST API as the single backend for this dashboard

This means your server talks to ONE API (Home Assistant) instead of 8+ vendor APIs.

To do this, replace each integration plugin's API calls with calls to:
```
http://your-homeassistant:8123/api/states/{entity_id}
http://your-homeassistant:8123/api/services/{domain}/{service}
```

## Adding New Devices

The plugin system makes adding new integrations straightforward:

1. Create a new file in `server/integrations/` (e.g., `roomba.js`)
2. Implement the integration interface (see server.js for examples)
3. Register it in the server startup
4. Add the UI card in the frontend

Each integration needs: `initialize()`, `getDevices()`, `executeCommand()`, and optionally `subscribe()` for real-time updates.

## Deployment for Remote Access

For cloud hosting (access from anywhere):

1. **Railway / Render / Fly.io** - Deploy the server folder
2. **Cloudflare Tunnel** - Expose your local server securely without port forwarding
3. **Tailscale** - VPN mesh network for secure access to home network

The PWA can be hosted on any static host (Netlify, Vercel, GitHub Pages) since it's just HTML/CSS/JS.

## Security Checklist

- [ ] Change JWT_SECRET to a strong random string (32+ characters)
- [ ] Enable HTTPS (required for PWA install and WebAuthn)
- [ ] Set up 2FA for owner accounts
- [ ] Use Cloudflare Tunnel or Tailscale instead of exposing ports
- [ ] Rotate API tokens for each vendor integration
- [ ] Set proper CORS origins (don't use *)
- [ ] Review role permissions (owner > admin > member > guest)

## User Roles

| Role   | Can Control Devices | Can Add Devices | Can Manage Users | Can Delete |
|--------|--------------------:|----------------:|-----------------:|-----------:|
| Owner  | Yes                 | Yes             | Yes              | Yes        |
| Admin  | Yes                 | Yes             | No               | No         |
| Member | Yes                 | No              | No               | No         |
| Guest  | View Only           | No              | No               | No         |
