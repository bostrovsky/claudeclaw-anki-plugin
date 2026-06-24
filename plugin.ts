/**
 * Anki plugin — accelerated-learning flashcards via Telegram + AnkiConnect.
 *
 * Migrated from the old "copy files into src/ + sed-patch core" install.
 * Registers commands/callbacks/migrations/MCP through the plugin extension
 * points. Core is consumed from its built form (../../dist/...); the shared
 * rendering engine (html-render, content-channel) is core infrastructure the
 * Anki card previews use — provided by the rendering add-on, soft at runtime
 * (PNG render falls back to text when absent).
 */
import path from 'path';
import { fileURLToPath } from 'url';

import type { ClaudeClawPlugin } from '../../src/plugin-context.js';
import { registerAnkiHandlers } from './handlers.js';
import { ANKI_SCHEMA_SQL } from './anki-db.js';

// Absolute path to the compiled MCP entry, resolved from this plugin's own
// location. The MCP host may spawn from any cwd, so a relative path can't be
// trusted — setup:plugins writes args verbatim. Works in both the bot and the
// setup CLI since both load this file from plugins/anki/.
const ANKI_MCP_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'anki-mcp.js');

const ANKI_ENV_VARS = [
  'GOOGLE_API_KEY',   // Gemini card generation, video analysis, auto-diagrams
  'CANVAS_URL',       // "Open in Canvas" button on card previews (optional)
  'CANVAS_PORT',
  'ANKI_CONNECT_URL', // AnkiConnect endpoint (default http://127.0.0.1:8765)
  'ANKI_PROFILE',     // per-tenant Anki Desktop profile
];

const ANKI_TELEGRAM_COMMANDS = [
  { command: 'card_help', description: '📇 Help for all Anki card commands' },
  { command: 'pending', description: 'List pending cards awaiting approval' },
  { command: 'cardsfromtext', description: 'Make cards from pasted text' },
  { command: 'cardsfromvideo', description: 'Make cards from a YouTube URL' },
  { command: 'importdoc', description: 'Import an MD / HTML / TXT file' },
  { command: 'importdeck', description: 'Install an existing Anki deck (.apkg)' },
  { command: 'offerdeck', description: 'Share a deck with another tenant' },
  { command: 'newcard', description: 'Manually create one card' },
  { command: 'editcard', description: 'Edit a pending card by id' },
  { command: 'previewcard', description: 'Re-send a pending card preview' },
];

// Every command the plugin owns (incl. /cancel, which isn't in the menu) so
// the message router doesn't forward them to Claude.
const ANKI_OWNED_COMMANDS = [
  ...ANKI_TELEGRAM_COMMANDS.map((c) => c.command),
  'cancel',
];

const plugin: ClaudeClawPlugin = {
  name: 'anki',
  version: '1.0.0',
  description: 'Accelerated-learning flashcards via Telegram + AnkiConnect',

  async register(ctx) {
    ctx.registerEnvVars(ANKI_ENV_VARS);
    ctx.registerTelegramCommands(ANKI_TELEGRAM_COMMANDS);
    ctx.registerOwnedCommands(ANKI_OWNED_COMMANDS);

    ctx.db.registerMigration({ id: 'anki-001-schema', sql: ANKI_SCHEMA_SQL });

    // The MCP server (anki-mcp.ts) compiles in place to plugins/anki/anki-mcp.js.
    // `npm run setup:plugins` writes this into each tenant's settings.json.
    ctx.registerMcpServer({
      name: 'anki',
      command: 'node',
      args: [ANKI_MCP_PATH],
      env: {
        CLAUDECLAW_DATA_DIR: '${TENANT_DIR}',
        CLAUDECLAW_AGENT_ID: 'main',
      },
    });

    // Commands, callbacks, and the message-router interrupts.
    await registerAnkiHandlers(ctx.bot, ctx.isMainProcess);
  },
};

export default plugin;
