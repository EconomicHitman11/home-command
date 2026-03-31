#!/bin/bash
# ============================================
# LERIOS COMMAND CENTER - GitHub Setup Script
# ============================================
# Run this from inside the home-command folder on your machine.
#
# Prerequisites:
#   1. Install GitHub CLI: brew install gh
#   2. Authenticate: gh auth login
#
# Usage:
#   cd /path/to/home-command
#   chmod +x setup-github.sh
#   ./setup-github.sh
# ============================================

set -e

echo "🇬🇷 Setting up Lerios Command Center on GitHub..."
echo ""

# Initialize git if not already
if [ ! -d ".git" ] || [ ! -f ".git/HEAD" ]; then
  rm -rf .git
  git init
  git branch -m main
fi

# Clean up any stale lock files
rm -f .git/index.lock

# Stage all files
git add .gitignore SETUP-GUIDE.md index.html manifest.json setup-github.sh
git add server/.env.example server/package.json server/server.js

# Create initial commit
git commit -m "Initial commit: Lerios Command Center smart home dashboard

PWA dashboard with Instagram-themed dark UI, Node.js backend API
with modular integration plugin system for Ring, Lutron, Sonos,
Apple TV, Nanit, Bay Alarm, Google Home, and thermostats.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>"

# Create private repo on GitHub and push
gh repo create smart-home-dashboard --private --source=. --push

echo ""
echo "✅ Done! Your repo is live at:"
gh repo view --web 2>/dev/null || echo "   https://github.com/$(gh api user -q .login)/smart-home-dashboard"
