/**
 * Anki plugin — database layer.
 *
 * Owns everything Anki-specific in the tenant DB: the schema (registered as the
 * `anki-001-schema` migration) and the `pending_doc_imports` CRUD used by the
 * multi-turn /importdoc flow. Lives in the plugin (not core) so the plugin is
 * self-contained and runs on a vanilla ClaudeClaw — core db.ts has no Anki code.
 *
 * The shared DB handle comes from core (`getDb`); the loader's migration runner
 * applies ANKI_SCHEMA_SQL before register() returns.
 */
import { getDb } from '../../dist/db.js';

/** Full Anki schema. Registered via ctx.db.registerMigration in plugin.ts. */
export const ANKI_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS anki_pending_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    proposed_at INTEGER NOT NULL,
    deck TEXT NOT NULL,
    model TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    media_json TEXT,
    source_type TEXT NOT NULL,
    source_ref TEXT,
    source_citation TEXT,
    content_hash TEXT,
    batch_id TEXT,
    chat_id TEXT,
    preview_message_id INTEGER,
    anki_note_id INTEGER,
    decided_at INTEGER,
    status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS idx_anki_pending_status ON anki_pending_cards(agent_id, status);
  CREATE INDEX IF NOT EXISTS idx_anki_pending_batch ON anki_pending_cards(batch_id);

  CREATE TABLE IF NOT EXISTS anki_card_meta (
    anki_note_id INTEGER PRIMARY KEY,
    agent_id TEXT NOT NULL,
    deck TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_ref TEXT,
    source_citation TEXT,
    content_hash TEXT,
    generated_at INTEGER NOT NULL,
    last_synced_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_anki_card_meta_agent ON anki_card_meta(agent_id);
  CREATE INDEX IF NOT EXISTS idx_anki_card_meta_source ON anki_card_meta(source_type, source_ref);

  CREATE TABLE IF NOT EXISTS pending_doc_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    doc_path TEXT NOT NULL,
    detected_kind TEXT NOT NULL,
    detected_block_count INTEGER,
    proposed_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'awaiting-action',
    action TEXT,
    target_deck TEXT,
    updated_at INTEGER NOT NULL,
    review_mode TEXT NOT NULL DEFAULT 'auto'
  );
  CREATE INDEX IF NOT EXISTS idx_pending_doc_imports_chat ON pending_doc_imports(chat_id, state);
`;

// ── pending_doc_imports CRUD ─────────────────────────────────────────

export interface PendingDocImportRow {
  id: number;
  chat_id: string;
  agent_id: string;
  doc_path: string;
  detected_kind: string;
  detected_block_count: number | null;
  proposed_at: number;
  state: string;
  action: string | null;
  target_deck: string | null;
  review_mode: string;
  updated_at: number;
}

export function createDocImport(input: {
  chatId: string;
  agentId: string;
  docPath: string;
  detectedKind: string;
  detectedBlockCount?: number;
}): number {
  const db = getDb();
  if (!db) throw new Error('db not initialized');
  // Cancel any prior active row for this chat — only one in-flight at a time.
  db.prepare(
    `UPDATE pending_doc_imports SET state = 'cancelled', updated_at = ? WHERE chat_id = ? AND state IN ('awaiting-action','awaiting-name','awaiting-deck-pick','awaiting-mode')`,
  ).run(Date.now(), input.chatId);
  const info = db
    .prepare(
      `INSERT INTO pending_doc_imports (chat_id, agent_id, doc_path, detected_kind, detected_block_count, proposed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.chatId,
      input.agentId,
      input.docPath,
      input.detectedKind,
      input.detectedBlockCount ?? null,
      Date.now(),
      Date.now(),
    );
  return Number(info.lastInsertRowid);
}

export function getActiveDocImport(chatId: string): PendingDocImportRow | null {
  const db = getDb();
  if (!db) throw new Error('db not initialized');
  const row = db
    .prepare(
      `SELECT * FROM pending_doc_imports WHERE chat_id = ? AND state IN ('awaiting-action','awaiting-name','awaiting-deck-pick','awaiting-mode') ORDER BY id DESC LIMIT 1`,
    )
    .get(chatId) as PendingDocImportRow | undefined;
  return row ?? null;
}

export function getDocImport(id: number): PendingDocImportRow | null {
  const db = getDb();
  if (!db) throw new Error('db not initialized');
  const row = db.prepare(`SELECT * FROM pending_doc_imports WHERE id = ?`).get(id) as
    | PendingDocImportRow
    | undefined;
  return row ?? null;
}

export function updateDocImport(
  id: number,
  updates: {
    state?: string;
    action?: string | null;
    targetDeck?: string | null;
    reviewMode?: string;
  },
): void {
  const db = getDb();
  if (!db) throw new Error('db not initialized');
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [Date.now()];
  if (updates.state !== undefined) {
    sets.push('state = ?');
    vals.push(updates.state);
  }
  if (updates.action !== undefined) {
    sets.push('action = ?');
    vals.push(updates.action);
  }
  if (updates.targetDeck !== undefined) {
    sets.push('target_deck = ?');
    vals.push(updates.targetDeck);
  }
  if (updates.reviewMode !== undefined) {
    sets.push('review_mode = ?');
    vals.push(updates.reviewMode);
  }
  vals.push(id);
  db.prepare(`UPDATE pending_doc_imports SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}
