/**
 * Cross-tenant deck offer flow.
 *
 * Each ClaudeClaw tenant runs in its own launchd process with its own
 * Anki profile and its own Telegram bot token. There is no shared bus, so
 * cross-tenant comms happen through the filesystem: the sender drops a
 * .apkg + JSON sidecar into the recipient's inbox dir, the recipient's
 * bot watches that dir and DMs the user with an Accept/Decline keyboard.
 *
 * Layout (host-absolute paths):
 *   ~/.claudeclaw/<tenant>/inbox/anki-offers/<offer-id>.json
 *   ~/.claudeclaw/<tenant>/inbox/anki-offers/<offer-id>.apkg
 *
 * The .apkg lives inside the RECIPIENT's tenant dir on purpose — that
 * dir is already on the recipient core's importPathAllowedPrefixes list,
 * so importPackage path validation works without special-casing.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore, type AnkiCore } from '../anki-mcp-core.js';
import { readEnvFile } from '../../../dist/env.js';
import { logger } from '../../../dist/logger.js';

let _core: AnkiCore | null = null;

function getCore(): AnkiCore {
  if (_core) return _core;
  const env = readEnvFile(['ANKI_CONNECT_URL', 'ANKI_PROFILE']);
  const dataDir = process.env.CLAUDECLAW_DATA_DIR;
  _core = createCore({
    ankiConnectUrl:
      process.env.ANKI_CONNECT_URL || env.ANKI_CONNECT_URL || 'http://127.0.0.1:8765',
    defaultProfile: process.env.ANKI_PROFILE || env.ANKI_PROFILE || '',
    importPathAllowedPrefixes: [os.tmpdir(), ...(dataDir ? [path.resolve(dataDir)] : [])],
  });
  return _core;
}

/** Test seam — inject a stub core. */
export function _setCoreForTests(core: AnkiCore | null): void {
  _core = core;
}

export interface OfferRecord {
  /** Random URL-safe id; also used as the apkg/json basename. */
  id: string;
  /** Sender tenant slug (e.g. "brian"). */
  from: string;
  /** Sender's Anki profile (used in the recipient-facing message). */
  fromProfile: string;
  /** Source deck name in the sender's profile. */
  deck: string;
  /** Number of notes (best-effort; 0 if export-side count fails). */
  noteCount: number;
  /** Absolute path to the .apkg sidecar inside the recipient's inbox. */
  apkgPath: string;
  /** Optional free-text note from the sender (sender-facing usage stub). */
  message?: string;
  /** ISO timestamp. */
  createdAt: string;
}

export interface OfferDeckOpts {
  /** Sender slug (tenant name). Defaults to basename of CLAUDECLAW_DATA_DIR. */
  fromTenant?: string;
  /** Recipient slug (tenant name). Must correspond to a sibling tenant dir. */
  toTenant: string;
  /** Source deck name as known to Anki. */
  deck: string;
  /** Sender's Anki profile (defaults to core's defaultProfile). */
  profile?: string;
  /** Optional free-text note shown to the recipient. */
  message?: string;
  /** Root of the per-tenant data dirs (defaults to ~/.claudeclaw). */
  tenantsRoot?: string;
}

export interface OfferDeckResult {
  offerId: string;
  apkgPath: string;
  jsonPath: string;
  noteCount: number;
}

/**
 * Returns the inbox dir for a tenant. Creates it if absent (idempotent).
 */
export function offerInboxDir(tenantSlug: string, tenantsRoot?: string): string {
  const root = tenantsRoot ?? path.join(os.homedir(), '.claudeclaw');
  const dir = path.join(root, tenantSlug, 'inbox', 'anki-offers');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Enumerate known tenants by scanning ~/.claudeclaw/<slug>/ for a `.env`
 * file. Filters out reserved sub-directories (agents, certs, etc.).
 * Excludes the sender if `excludeSelf` is passed.
 */
export function listTenants(opts: { tenantsRoot?: string; excludeSelf?: string } = {}): string[] {
  const root = opts.tenantsRoot ?? path.join(os.homedir(), '.claudeclaw');
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (opts.excludeSelf && entry.name === opts.excludeSelf) continue;
    const envPath = path.join(root, entry.name, '.env');
    if (fs.existsSync(envPath)) out.push(entry.name);
  }
  return out.sort();
}

/**
 * Derive the current tenant slug from CLAUDECLAW_DATA_DIR. Falls back to
 * 'unknown' if the env isn't set (only happens in tests / legacy setups).
 */
export function currentTenantSlug(): string {
  const dataDir = process.env.CLAUDECLAW_DATA_DIR;
  if (!dataDir) return 'unknown';
  return path.basename(path.resolve(dataDir));
}

/**
 * Sender side: export <deck> from the sender's Anki profile into the
 * recipient's inbox dir, write a JSON sidecar, return the offer record.
 *
 * Throws on:
 *   - unknown recipient tenant
 *   - deck doesn't exist in sender's profile
 *   - exportPackage returns false
 */
export async function offerDeck(opts: OfferDeckOpts): Promise<OfferDeckResult> {
  const core = getCore();
  const fromTenant = opts.fromTenant ?? currentTenantSlug();
  const profile = opts.profile || core.config.defaultProfile;
  const tenantsRoot = opts.tenantsRoot ?? path.join(os.homedir(), '.claudeclaw');

  // Validate recipient
  const recipientDir = path.join(tenantsRoot, opts.toTenant);
  if (!fs.existsSync(path.join(recipientDir, '.env'))) {
    throw new Error(
      `recipient tenant "${opts.toTenant}" not found (no ${recipientDir}/.env)`,
    );
  }
  if (opts.toTenant === fromTenant) {
    throw new Error('cannot offer a deck to yourself');
  }

  const inboxDir = offerInboxDir(opts.toTenant, tenantsRoot);
  const offerId = crypto.randomBytes(8).toString('hex');
  const apkgPath = path.join(inboxDir, `${offerId}.apkg`);
  const jsonPath = path.join(inboxDir, `${offerId}.json`);

  let noteCount = 0;
  await core.withProfileLock(async () => {
    await core.ensureProfile(profile);

    // Validate deck exists
    const decks = await core.ankiCall<string[]>('deckNames');
    if (!decks.includes(opts.deck)) {
      throw new Error(`deck "${opts.deck}" not found in profile "${profile}"`);
    }

    // Best-effort note count (used in the recipient-facing message)
    try {
      const ids = await core.ankiCall<number[]>('findNotes', {
        query: `"deck:${opts.deck}"`,
      });
      noteCount = Array.isArray(ids) ? ids.length : 0;
    } catch (err: unknown) {
      logger.warn({ err, deck: opts.deck }, 'offerDeck: findNotes failed; continuing');
    }

    // Export (writes the apkg synchronously inside AnkiConnect)
    const ok = await core.ankiCall<boolean>(
      'exportPackage',
      { deck: opts.deck, path: apkgPath, includeSched: false },
      300_000,
    );
    if (!ok) {
      throw new Error(`exportPackage returned false for deck "${opts.deck}"`);
    }
  });

  // Verify the .apkg actually landed
  if (!fs.existsSync(apkgPath)) {
    throw new Error(`exportPackage reported success but ${apkgPath} is missing`);
  }

  const record: OfferRecord = {
    id: offerId,
    from: fromTenant,
    fromProfile: profile,
    deck: opts.deck,
    noteCount,
    apkgPath,
    message: opts.message,
    createdAt: new Date().toISOString(),
  };

  // Write JSON atomically (tmp + rename) so the watcher never sees a
  // partially-written file.
  const tmpPath = `${jsonPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf8');
  fs.renameSync(tmpPath, jsonPath);

  logger.info(
    { offerId, from: fromTenant, to: opts.toTenant, deck: opts.deck, noteCount },
    'offerDeck: wrote offer to recipient inbox',
  );

  return { offerId, apkgPath, jsonPath, noteCount };
}

/**
 * Recipient side: read an offer record by id from this tenant's inbox.
 * Returns null if the offer doesn't exist (e.g. already accepted/declined
 * elsewhere or never existed).
 */
export function readOffer(offerId: string, tenantsRoot?: string): OfferRecord | null {
  const inboxDir = offerInboxDir(currentTenantSlug(), tenantsRoot);
  const jsonPath = path.join(inboxDir, `${offerId}.json`);
  if (!fs.existsSync(jsonPath)) return null;
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8');
    const rec = JSON.parse(raw) as OfferRecord;
    if (rec.id !== offerId) return null;
    return rec;
  } catch (err: unknown) {
    logger.warn({ err, offerId }, 'readOffer: parse failed');
    return null;
  }
}

/**
 * Recipient side: list all pending offer records in this tenant's inbox.
 * Used on bot boot to surface offers that arrived while the bot was down.
 */
export function listPendingOffers(tenantsRoot?: string): OfferRecord[] {
  const inboxDir = offerInboxDir(currentTenantSlug(), tenantsRoot);
  const out: OfferRecord[] = [];
  for (const entry of fs.readdirSync(inboxDir)) {
    if (!entry.endsWith('.json')) continue;
    if (entry.endsWith('.tmp.json') || entry.endsWith('.json.tmp')) continue;
    const id = entry.slice(0, -5);
    const rec = readOffer(id, tenantsRoot);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface AcceptOfferResult {
  imported: boolean;
  newDecks: string[];
  syncOk: boolean;
  syncError?: string;
}

/**
 * Recipient side: import the offered .apkg into this tenant's profile,
 * sync, and clean up both the .apkg and .json files. Throws on import
 * failure (leaves the files in place so the user can retry).
 *
 * The imported deck lands under "Shared::<sender>::<original>" so it
 * stays distinguishable from locally-generated decks.
 */
export async function acceptOffer(
  offerId: string,
  opts: { profile?: string; tenantsRoot?: string } = {},
): Promise<AcceptOfferResult> {
  const core = getCore();
  const profile = opts.profile || core.config.defaultProfile;
  const record = readOffer(offerId, opts.tenantsRoot);
  if (!record) {
    throw new Error(`offer "${offerId}" not found`);
  }
  if (!fs.existsSync(record.apkgPath)) {
    throw new Error(`offer "${offerId}" apkg missing at ${record.apkgPath}`);
  }

  core.validateImportPath(record.apkgPath);

  let imported = false;
  let newDecks: string[] = [];
  await core.withProfileLock(async () => {
    await core.ensureProfile(profile);
    const preDecks = await core.ankiCall<string[]>('deckNames');
    imported = await core.ankiCall<boolean>(
      'importPackage',
      { path: record.apkgPath },
      300_000,
    );
    const postDecks = await core.ankiCall<string[]>('deckNames');
    const introduced = postDecks.filter((d) => !preDecks.includes(d));

    // Namespace as Shared::<sender>::<original-deck>
    const namespace = `Shared::${record.from}`;
    for (const deck of introduced) {
      if (deck.startsWith(`${namespace}::`)) {
        newDecks.push(deck);
        continue;
      }
      const targetDeck = `${namespace}::${deck}`;
      await core.ankiCall<null>('createDeck', { deck: targetDeck });
      const cardIds = await core.ankiCall<number[]>('findCards', {
        query: `"deck:${deck}"`,
      });
      if (cardIds.length > 0) {
        await core.ankiCall<null>('changeDeck', { cards: cardIds, deck: targetDeck });
      }
      newDecks.push(targetDeck);
    }
  });

  // Sync outside the lock
  let syncOk = true;
  let syncError: string | undefined;
  try {
    await core.ankiCall<null>('sync', {}, 300_000);
  } catch (err: unknown) {
    syncOk = false;
    syncError = err instanceof Error ? err.message : String(err);
    logger.warn({ err: syncError, offerId }, 'acceptOffer: post-import sync failed');
  }

  // Cleanup — only after import succeeded (sync failure is non-fatal)
  if (imported) {
    fs.unlink(record.apkgPath, () => {});
    const jsonPath = path.join(
      offerInboxDir(currentTenantSlug(), opts.tenantsRoot),
      `${offerId}.json`,
    );
    fs.unlink(jsonPath, () => {});
  }

  logger.info(
    { offerId, from: record.from, deck: record.deck, newDecks, syncOk },
    'acceptOffer: imported',
  );

  return { imported, newDecks, syncOk, syncError };
}

/**
 * Recipient side: delete the offer files without importing. Idempotent.
 */
export function declineOffer(offerId: string, tenantsRoot?: string): void {
  const inboxDir = offerInboxDir(currentTenantSlug(), tenantsRoot);
  const jsonPath = path.join(inboxDir, `${offerId}.json`);
  const apkgPath = path.join(inboxDir, `${offerId}.apkg`);
  fs.unlink(jsonPath, () => {});
  fs.unlink(apkgPath, () => {});
  logger.info({ offerId }, 'declineOffer: deleted offer files');
}
