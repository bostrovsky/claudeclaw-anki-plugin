---
name: install-anki
description: Install the ClaudeClaw Anki plugin — Telegram flashcards into Anki Desktop (AnkiConnect) with card generation from text/video/docs. Requires the ClaudeClaw plugin loader + rendering add-on.
argument-hint: ""
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion
user-invocable: true
---

# Install the ClaudeClaw Anki plugin

This installs the Anki flashcard plugin from
https://github.com/bostrovsky/claudeclaw-anki-plugin.git

## Prerequisites — CHECK THESE FIRST (the plugin needs the plugin infrastructure)

### Step 1: Confirm the plugin loader is installed

```bash
PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
ls "$PROJECT_ROOT/src/plugin-loader.ts" 2>/dev/null && echo "loader: OK" || echo "loader: MISSING"
```

If MISSING, the plugin loader (`claudeclaw-plugins`) is not installed and **nothing here will work**. Stop and install it first:
`git clone https://github.com/bostrovsky/claudeclaw-plugins.git && bash claudeclaw-plugins/install.sh`. Then come back.

### Step 2: Confirm the rendering add-on (for PNG card previews)

```bash
ls "$PROJECT_ROOT/src/html-render.ts" 2>/dev/null && echo "rendering: OK" || echo "rendering: MISSING (previews will be text-only)"
```

If MISSING, recommend installing it: `bash claudeclaw-plugins/install-rendering.sh`. It's a soft dependency — Anki works without it but card previews fall back to plain text.

### Step 3: Confirm Anki Desktop + AnkiConnect

Ask the user: is Anki Desktop running with the AnkiConnect add-on (#2055492159) installed? Cards land there via `http://127.0.0.1:8765`. If not, point them to https://ankiweb.net/shared/info/2055492159.

### Step 4: Confirm a Gemini key

Card generation needs `GOOGLE_API_KEY` in the tenant `.env`. Ask the user for one (aistudio.google.com, free) if absent.

## Install

```bash
cd "$PROJECT_ROOT"
git clone https://github.com/bostrovsky/claudeclaw-anki-plugin.git plugins/anki
npm run build
npm run setup:plugins
```

## Configure the tenant .env

Ask for the Anki profile name and Gemini key, then add to the tenant `.env`:

```
GOOGLE_API_KEY=<key>
ANKI_CONNECT_URL=http://127.0.0.1:8765
ANKI_PROFILE=<the tenant's Anki Desktop profile>
```

## Restart and verify

```bash
launchctl kickstart -k gui/$(id -u)/com.claudeclaw.<tenant>
grep "plugin] loaded anki" /tmp/claudeclaw-<tenant>.log | tail -1   # should show anki@1.0.0
```

Tell the user to send `/card_help`, then try `/cardsfromtext <deck>` with a paragraph below it — a card preview with an Approve button should come back and, on approve, the card should appear in Anki Desktop.

## Troubleshooting

- **Plugin didn't load**: confirm `plugins/anki/plugin.js` exists after `npm run build`; check the log for `Failed to load plugin anki`.
- **Cards generate but don't reach Anki**: AnkiConnect not running / wrong profile. Check `ANKI_CONNECT_URL` and `ANKI_PROFILE`.
- **Previews are text-only**: the rendering add-on isn't installed (`bash claudeclaw-plugins/install-rendering.sh` + `npx playwright install chromium`).
- **"Source text is empty or too short"**: `/cardsfromtext` needs the deck name on the FIRST line, content on the lines below.
