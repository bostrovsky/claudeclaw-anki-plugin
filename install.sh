#!/usr/bin/env bash
#
# claudeclaw-anki (plugin) — convenience installer.
#
# Run from your ClaudeClaw OS root AFTER cloning this repo into plugins/anki:
#   git clone https://github.com/bostrovsky/claudeclaw-anki-plugin.git plugins/anki
#   bash plugins/anki/install.sh
#
# Checks the required plugin infrastructure, builds, and wires the MCP server.
#
set -euo pipefail

CLAW_DIR="$(pwd)"

# ── Prerequisite 1: the plugin loader (HARD requirement) ──────────────
if [ ! -f "$CLAW_DIR/src/plugin-loader.ts" ]; then
  echo "ERROR: the ClaudeClaw plugin loader is not installed."
  echo "This plugin requires it — nothing here works without it. Install it first:"
  echo "  git clone https://github.com/bostrovsky/claudeclaw-plugins.git"
  echo "  bash claudeclaw-plugins/install.sh"
  echo "Then re-run this from your ClaudeClaw OS root."
  exit 1
fi
if [ ! -d "$CLAW_DIR/plugins/anki" ]; then
  echo "ERROR: run this from your ClaudeClaw OS root, after cloning into plugins/anki."
  exit 1
fi

# ── Prerequisite 2: the rendering add-on (SOFT — PNG previews) ────────
if [ ! -f "$CLAW_DIR/src/html-render.ts" ]; then
  echo "NOTE: the rendering add-on is not installed — card previews will be TEXT-ONLY."
  echo "  For rendered PNG previews: bash claudeclaw-plugins/install-rendering.sh"
  echo "  (Anki works without it; continuing.)"
  echo ""
fi

echo "Building (compiles the Anki plugin alongside core)..."
npm run build

echo "Wiring the Anki MCP server into tenant settings.json..."
npm run setup:plugins

cat <<'NEXT'

============================================================
  Anki plugin installed.
============================================================

Still required before flashcards work:
  1. Anki Desktop running with the AnkiConnect add-on (#2055492159).
  2. In each tenant .env:
       GOOGLE_API_KEY=<gemini key>           # card generation
       ANKI_CONNECT_URL=http://127.0.0.1:8765
       ANKI_PROFILE=<the tenant's Anki profile>
  3. Restart the tenant, then send /card_help to confirm.

If you installed the rendering add-on, also run: npx playwright install chromium
NEXT
