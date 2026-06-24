/**
 * Anki bot handlers — extracted from core bot.ts during the plugin migration.
 *
 * registerAnkiHandlers(bot) wires the 11 commands, 15 callback queries, and the
 * message-router interrupts (cardsfromtext/video custom-number replies, importdoc
 * deck-name reply) onto the bot. Called from plugin.ts register().
 *
 * Core is consumed from its built form (../../dist/...). Anki modules are siblings.
 */
import fs from 'fs';
import { Bot, InlineKeyboard } from 'grammy';

import { logger } from '../../dist/logger.js';
import { AGENT_ID, ALLOWED_CHAT_ID, activeBotToken } from '../../dist/config.js';
import { downloadMedia } from '../../dist/media.js';
import { replyIfLocked } from '../../dist/bot.js';
import { isLocked } from '../../dist/security.js';
import { getActiveDocImport, getDocImport, updateDocImport } from './anki-db.js';

import {
  approvePending, editPendingAndRePreview, getPendingCard, listPendingByAgent,
  listPendingByBatch, proposePendingCard, rejectPending, sendPendingPreview,
} from './anki-pending.js';
import { importApkg } from './anki-adapters/import-apkg.js';
import {
  acceptOffer, currentTenantSlug, declineOffer, listPendingOffers, listTenants,
  offerDeck, offerInboxDir, readOffer, type OfferRecord,
} from './anki-adapters/offer-deck.js';
import { sendCardsFromText, analyzeCardSource } from './anki-adapters/text.js';
import { sendCardsFromVideo, isYouTubeUrl, analyzeVideoSource } from './anki-adapters/video.js';
import {
  actionPickKeyboard, beginDocImport, deckPickKeyboard, executeDocImport,
  listExistingDecks, modePickKeyboard, summarizeDocForUser,
} from './anki-adapters/doc-import.js';

/** Pure auth check (inlined from bot.ts — only depends on ALLOWED_CHAT_ID). */
function isAuthorised(chatId: number): boolean {
  if (!ALLOWED_CHAT_ID) return true;
  return chatId.toString() === ALLOWED_CHAT_ID;
}

//
// When the user runs /cardsfromtext without max=, the bot does a single
// "analyze" Gemini call and presents an inline keyboard with the
// estimated count + breakdown. The keyboard's callback_data carries an
// integer id that points into this map. The map entry holds the source
// text + parsed flags so the callback handler can fire generation
// without re-parsing or re-receiving the source. Entries time out after
// 30 minutes to avoid leaking memory on abandoned analyses.
interface CardAnalysisStash {
  sourceText: string;
  deck: string;
  topicHint?: string;
  autoApprove: boolean;
  preferDiagrams: boolean;
  analysis: import('./anki-adapters/prompts.js').SourceAnalysis;
  expiresAt: number;
}
const _cardAnalysisStash = new Map<number, CardAnalysisStash>();
const _customNumberStash = new Map<string, CardAnalysisStash>(); // chatId → entry awaiting reply
let _nextCardAnalysisId = 1;
function stashCardAnalysis(_chatId: string, entry: Omit<CardAnalysisStash, 'expiresAt'>): number {
  const id = _nextCardAnalysisId++;
  _cardAnalysisStash.set(id, { ...entry, expiresAt: Date.now() + 30 * 60_000 });
  return id;
}
function popCardAnalysis(id: number): CardAnalysisStash | null {
  const entry = _cardAnalysisStash.get(id);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    _cardAnalysisStash.delete(id);
    return null;
  }
  _cardAnalysisStash.delete(id);
  return entry;
}
function stashCustomNumberRequest(chatId: string, entry: Omit<CardAnalysisStash, 'expiresAt'>): void {
  _customNumberStash.set(chatId, { ...entry, expiresAt: Date.now() + 5 * 60_000 });
}
function popCustomNumberRequest(chatId: string): CardAnalysisStash | null {
  const entry = _customNumberStash.get(chatId);
  if (!entry || entry.expiresAt < Date.now()) {
    _customNumberStash.delete(chatId);
    return null;
  }
  _customNumberStash.delete(chatId);
  return entry;
}

// Parallel stash for /cardsfromvideo analyze→confirm. Same shape but
// holds a video URL instead of source text. Separate maps so the
// callback handlers can't collide and the TTL accounting stays clean.
interface VideoAnalysisStash {
  videoUrl: string;
  deck: string;
  topicHint?: string;
  autoApprove: boolean;
  analysis: import('./anki-adapters/prompts.js').SourceAnalysis;
  expiresAt: number;
}
const _videoAnalysisStash = new Map<number, VideoAnalysisStash>();
const _videoCustomNumberStash = new Map<string, VideoAnalysisStash>();
let _nextVideoAnalysisId = 1;
function stashVideoAnalysis(_chatId: string, entry: Omit<VideoAnalysisStash, 'expiresAt'>): number {
  const id = _nextVideoAnalysisId++;
  _videoAnalysisStash.set(id, { ...entry, expiresAt: Date.now() + 30 * 60_000 });
  return id;
}
function popVideoAnalysis(id: number): VideoAnalysisStash | null {
  const entry = _videoAnalysisStash.get(id);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    _videoAnalysisStash.delete(id);
    return null;
  }
  _videoAnalysisStash.delete(id);
  return entry;
}
function stashVideoCustomNumberRequest(chatId: string, entry: Omit<VideoAnalysisStash, 'expiresAt'>): void {
  _videoCustomNumberStash.set(chatId, { ...entry, expiresAt: Date.now() + 5 * 60_000 });
}
function popVideoCustomNumberRequest(chatId: string): VideoAnalysisStash | null {
  const entry = _videoCustomNumberStash.get(chatId);
  if (!entry || entry.expiresAt < Date.now()) {
    _videoCustomNumberStash.delete(chatId);
    return null;
  }
  _videoCustomNumberStash.delete(chatId);
  return entry;
}

export async function registerAnkiHandlers(bot: Bot, isMainProcess = false): Promise<void> {
  // ── Anki pending-card approval gate (Story 2) ─────────────────────
  //
  // The Telegram inline-keyboard buttons on every pending-card preview
  // route here. Each button carries callback data of the form
  // "anki-approve:<id>", "anki-reject:<id>", "anki-edit:<id>", or
  // "anki-approve-batch:<batchId>".
  //
  // Authz pattern (P4/P16 fixes): every handler explicitly returns when
  // ctx.chat is undefined OR the chat id is not in the tenant allowlist.
  // Don't coerce missing chats to 0 — fall through cleanly to deny.

  bot.callbackQuery(/^anki-approve:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const id = parseInt(ctx.match![1], 10);
    try {
      await ctx.answerCallbackQuery({ text: 'Approving...' });
      const card = getPendingCard(id);
      if (!card) {
        await ctx.reply(`Pending card ${id} not found.`);
        return;
      }
      if (card.status === 'approved') {
        await ctx.reply(`Card ${id} was already approved (Anki note ${card.ankiNoteId}).`);
        return;
      }
      const result = await approvePending(id);
      const syncSuffix = result.syncOk ? ' Synced to AnkiWeb.' : ` (sync failed: ${result.syncError ?? 'unknown'})`;
      await ctx.reply(`✅ Approved card ${id} → Anki note ${result.ankiNoteId}.${syncSuffix}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, cardId: id }, 'anki approve failed');
      await ctx.reply(`Approve failed for card ${id}: ${msg}`);
    }
  });

  bot.callbackQuery(/^anki-reject:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const id = parseInt(ctx.match![1], 10);
    await ctx.answerCallbackQuery({ text: 'Rejecting...' });
    const card = rejectPending(id);
    if (!card) {
      await ctx.reply(`Pending card ${id} not found.`);
      return;
    }
    if (card.status === 'rejected') {
      await ctx.reply(`❌ Rejected card ${id}.`);
    } else {
      await ctx.reply(`Card ${id} is ${card.status}; nothing to reject.`);
    }
  });

  bot.callbackQuery(/^anki-edit:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const id = parseInt(ctx.match![1], 10);
    await ctx.answerCallbackQuery();
    const card = getPendingCard(id);
    if (!card) {
      await ctx.reply(`Pending card ${id} not found.`);
      return;
    }
    if (card.status === 'approved' || card.status === 'rejected') {
      await ctx.reply(
        `Card ${id} is ${card.status}; cannot edit. Use /newcard to propose a new one.`,
      );
      return;
    }
    await ctx.reply(
      `Reply with the edit using:\n\`/editcard ${id} front: NEW FRONT TEXT\`\n` +
        `or to change multiple fields, separate with newlines and the field name + colon:\n` +
        `\`/editcard ${id}\nfront: ...\nback: ...\``,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery(/^anki-approve-batch:(.+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const batchId = ctx.match![1];
    await ctx.answerCallbackQuery({ text: 'Approving batch...' });
    const pending = listPendingByBatch(batchId, 'pending');
    if (pending.length === 0) {
      await ctx.reply(`No pending cards left in batch ${batchId}.`);
      return;
    }
    let approved = 0;
    let failed = 0;
    const failures: string[] = [];
    for (const card of pending) {
      try {
        await approvePending(card.id);
        approved++;
      } catch (err: unknown) {
        failed++;
        failures.push(`${card.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const summary =
      `Batch ${batchId}: ${approved} approved` +
      (failed > 0 ? `, ${failed} failed:\n${failures.join('\n').slice(0, 800)}` : '.');
    await ctx.reply(summary);
  });

  // /newcard <deck>\nfront: ...\nback: ...[\nsource: ...]\n[tags: a, b]
  //
  // Spec AC#6 entry point — propose a single pending card manually and
  // immediately send the preview. The natural-language route (an agent
  // crafting the card via prompt) lands in proposePendingCard the same
  // way; this command just exposes the primitive directly to the user.
  bot.command('newcard', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = ctx.match?.toString() ?? '';
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) {
      await ctx.reply(
        'Usage:\n/newcard <deck>\nfront: ...\nback: ...\n[source: ...]\n[tags: a, b]',
      );
      return;
    }
    const deck = lines[0];
    if (!deck.includes('::') && !/^[A-Za-z]/.test(deck)) {
      await ctx.reply('First line must be the deck name (e.g. Bridge::Conventions::Stayman).');
      return;
    }
    const updates: Record<string, string> = {};
    let tags: string[] = [];
    let currentKey: string | null = null;
    for (const line of lines.slice(1)) {
      const match = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (match) {
        const fieldName = match[1].toLowerCase();
        if (fieldName === 'tags') {
          tags = match[2].split(/[,\s]+/).filter(Boolean);
          currentKey = null;
          continue;
        }
        currentKey = fieldName === 'front' ? 'Front'
          : fieldName === 'back' ? 'Back'
          : fieldName === 'source' ? 'Source'
          : fieldName === 'text' ? 'Text'
          : fieldName === 'extra' || fieldName === 'backextra' ? 'BackExtra'
          : match[1];
        updates[currentKey] = match[2];
      } else if (currentKey) {
        updates[currentKey] = (updates[currentKey] + '\n' + line).trim();
      }
    }
    if (!updates.Front && !updates.Text) {
      await ctx.reply('Card must include either `front:` (basic) or `text:` (cloze).');
      return;
    }
    const isCloze = !!updates.Text;
    try {
      const card = proposePendingCard({
        agentId: AGENT_ID,
        deck,
        model: isCloze ? 'ClaudeClaw Cloze Rich' : 'ClaudeClaw Basic Rich',
        fields: updates,
        tags,
        sourceType: 'manual',
        sourceCitation: updates.Source || 'Telegram /newcard',
        chatId: ctx.chat!.id.toString(),
      });
      await sendPendingPreview(ctx, card);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`Could not propose card: ${msg}`);
    }
  });

  // /editcard <id>\nfront: ...\nback: ...  — edits a pending card and re-sends preview
  bot.command('editcard', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = ctx.match?.toString() ?? '';
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) {
      await ctx.reply('Usage: /editcard <id>\\nfront: NEW\\nback: NEW');
      return;
    }
    const firstSpace = lines[0].search(/\s/);
    const idStr = firstSpace > 0 ? lines[0].slice(0, firstSpace) : lines[0];
    // P14 fix: strict numeric. parseInt('42abc') === 42 silently edited the
    // wrong card. Reject any non-numeric trailing characters.
    if (!/^\d+$/.test(idStr)) {
      await ctx.reply(`Bad card id: "${idStr}". Must be a positive integer.`);
      return;
    }
    const id = parseInt(idStr, 10);
    // Reassemble field-update blocks: first line may carry trailing "field: value" after the id
    const fieldText: string[] = [];
    if (firstSpace > 0) fieldText.push(lines[0].slice(firstSpace + 1).trim());
    fieldText.push(...lines.slice(1));
    const updates: Record<string, string> = {};
    const unrecognized: string[] = [];
    let currentKey: string | null = null;
    for (const line of fieldText) {
      const match = line.match(/^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (match) {
        const fieldName = match[1].toLowerCase();
        // Normalize common lowercase tokens to Anki field names
        currentKey = fieldName === 'front' ? 'Front'
          : fieldName === 'back' ? 'Back'
          : fieldName === 'source' ? 'Source'
          : fieldName === 'text' ? 'Text'
          : fieldName === 'extra' || fieldName === 'backextra' ? 'BackExtra'
          : match[1];
        updates[currentKey] = match[2];
      } else if (currentKey) {
        updates[currentKey] = (updates[currentKey] + '\n' + line).trim();
      } else {
        // No field claimed yet AND the line isn't a "key: value" — flag it
        // so the user knows we didn't drop it silently.
        unrecognized.push(line);
      }
    }
    if (Object.keys(updates).length === 0) {
      await ctx.reply('No field updates parsed. Use "field: value" on each line.');
      return;
    }
    try {
      const card = await editPendingAndRePreview(ctx, id, updates);
      if (!card) {
        await ctx.reply(`Pending card ${id} not found.`);
        return;
      }
      if (unrecognized.length > 0) {
        await ctx.reply(`Note: ignored ${unrecognized.length} line(s) before any field: ${unrecognized.slice(0, 3).join(' / ')}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`Edit failed: ${msg}`);
    }
  });

  // /pending — list pending cards for this agent
  bot.command('pending', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const cards = listPendingByAgent(AGENT_ID, 25);
    if (cards.length === 0) {
      await ctx.reply('No pending cards.');
      return;
    }
    const lines = cards.map((c) => {
      const front = (c.fields.Front || c.fields.Text || '').replace(/\s+/g, ' ').slice(0, 60);
      return `• #${c.id} [${c.deck}] ${front}${front.length === 60 ? '…' : ''}`;
    });
    // P7 fix: previously sent with parse_mode 'HTML' but the content contains
    // raw deck names / front text with no HTML escaping. Telegram would reject
    // or misrender if any value contained < > or &. Drop parse_mode entirely.
    await ctx.reply(`Pending cards (${cards.length}):\n${lines.join('\n')}`);
  });

  // /cardsfromtext — first line is the deck, body is the source text.
  // Optional flags on the deck line: " topic=<hint>" and " max=<N>".
  bot.command('cardsfromtext', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = ctx.match?.toString() ?? '';
    const lines = raw.split(/\r?\n/);
    const header = (lines[0] ?? '').trim();
    if (!header) {
      await ctx.reply(
        'Usage:\n/cardsfromtext <deck> [topic=<hint>] [max=<N>] [auto=1]\n<paste the source text on the lines below>',
      );
      return;
    }
    // Strip square brackets — users often copy the [topic=...] [max=...]
    // usage notation literally. Be forgiving.
    let deckPart = header.replace(/[\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    // Pull off auto=1, diagrams=1, topic=..., max=...
    let topicHint: string | undefined;
    let maxCards: number | undefined;
    let autoApprove = false;
    let preferDiagrams = false;
    const autoMatch = deckPart.match(/\bauto(?:=(?:1|true|yes))?\b/);
    if (autoMatch) {
      autoApprove = true;
      deckPart = deckPart.replace(autoMatch[0], '').trim();
    }
    const diagMatch = deckPart.match(/\bdiagrams?(?:=(?:1|true|yes))?\b/);
    if (diagMatch) {
      preferDiagrams = true;
      deckPart = deckPart.replace(diagMatch[0], '').trim();
    }
    const topicMatch = deckPart.match(/\btopic=(\S.*?)(?=\s+\w+=|$)/);
    if (topicMatch) {
      topicHint = topicMatch[1].trim();
      deckPart = deckPart.replace(topicMatch[0], '').trim();
    }
    const maxNumMatch = deckPart.match(/\bmax=(\d+)\b/);
    const maxAnyMatch = deckPart.match(/\bmax=(\S+)/);
    if (maxNumMatch) {
      maxCards = parseInt(maxNumMatch[1], 10);
      deckPart = deckPart.replace(maxNumMatch[0], '').trim();
      // Per-call cap is 40; larger requests trigger an iterative loop that
      // makes multiple Gemini calls and aggregates, stopping early when the
      // source is exhausted (dedup catches all drafts in a pass).
      if (maxCards > 600) {
        await ctx.reply(`max=${maxCards} is over the 600-card ceiling. Capping at 600.`);
        maxCards = 600;
      }
    } else if (maxAnyMatch) {
      await ctx.reply(`Ignoring max="${maxAnyMatch[1]}" — must be a positive integer.`);
      deckPart = deckPart.replace(maxAnyMatch[0], '').trim();
    }
    const deck = deckPart.trim();
    if (!deck) {
      await ctx.reply('Deck name is required as the first token of the first line.');
      return;
    }
    const sourceText = lines.slice(1).join('\n').trim();
    if (sourceText.length < 40) {
      await ctx.reply('Source text is empty or too short. Paste the content on the lines below the deck header.');
      return;
    }
    // If the user did NOT specify max=, run the analyze-first flow.
    // Otherwise (explicit max), trust the user and go straight to gen.
    if (maxCards === undefined) {
      try {
        await ctx.reply(`📊 Analyzing source (~${sourceText.length} chars)…`);
        const analysis = await analyzeCardSource(sourceText, {
          sourceLabel: `Pasted text · ${deck}`,
          topicHint,
        });
        const chatIdStr = ctx.chat!.id.toString();
        const aid = stashCardAnalysis(chatIdStr, {
          sourceText,
          deck,
          topicHint,
          autoApprove,
          preferDiagrams,
          analysis,
        });
        const mix = analysis.archetypeMix;
        const mixLine = [
          mix.basic && `${mix.basic} basic`,
          mix.cloze && `${mix.cloze} cloze`,
          mix.definition && `${mix.definition} definition`,
          mix.scenario && `${mix.scenario} scenario`,
          mix.comparison && `${mix.comparison} comparison`,
        ].filter(Boolean).join(' · ');
        const sectionsLine = analysis.sections.length > 0
          ? `\nSections: ${analysis.sections.slice(0, 6).join(' · ')}`
          : '';
        const summaryHtml = [
          `📊 <b>Analysis</b>`,
          ``,
          `<b>Estimated cards:</b> ~${analysis.estimatedCards}`,
          mixLine ? `<b>Mix:</b> ${mixLine}` : '',
          analysis.estimatedDiagrams > 0 ? `<b>Diagrams:</b> ${analysis.estimatedDiagrams} cards likely to benefit` : '<b>Diagrams:</b> probably none needed',
          sectionsLine.trim() ? sectionsLine.trim() : '',
          ``,
          `<i>${analysis.quality}</i>`,
          analysis.recommendation ? `<i>${analysis.recommendation}</i>` : '',
        ].filter(Boolean).join('\n');
        const { InlineKeyboard: IK } = await import('grammy');
        const diagBtn = preferDiagrams
          ? `🎨 Prefer diagrams: ON`
          : `🎨 Prefer diagrams: OFF`;
        const kb = new IK()
          .text(`✅ Generate ~${analysis.estimatedCards} (auto)`, `cft-go:${aid}:auto:${analysis.estimatedCards}`)
          .row()
          .text(`👀 Generate ~${analysis.estimatedCards} (review each)`, `cft-go:${aid}:review:${analysis.estimatedCards}`)
          .row()
          .text(`🔢 Different number…`, `cft-go:${aid}:custom:0`)
          .row()
          .text(diagBtn, `cft-toggle-diag:${aid}`)
          .row()
          .text('❌ Cancel', `cft-cancel:${aid}`);
        await ctx.reply(summaryHtml, { parse_mode: 'HTML', reply_markup: kb });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err: msg, deck }, 'cards-from-text analysis failed');
        await ctx.reply(`Analysis failed: ${msg}\nYou can skip analysis by passing max=N explicitly.`);
      }
      return;
    }

    // Explicit max= path — straight to generation
    try {
      const modeLabel = autoApprove ? '⚡ auto-import' : '👀 review-each';
      await ctx.reply(`Drafting cards from ~${sourceText.length} chars into ${deck} (${modeLabel})…`);
      await sendCardsFromText(ctx, sourceText, {
        deck,
        sourceLabel: `Pasted text · ${deck}`,
        sourceType: 'text-paste',
        topicHint,
        maxCards,
        agentId: AGENT_ID,
        chatId: ctx.chat!.id.toString(),
        autoApprove,
        preferDiagrams,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, deck }, 'cards-from-text failed');
      await ctx.reply(`Could not draft cards: ${msg}`);
    }
  });

  // ── cards-from-text analyze→confirm flow callback handlers ──────────

  bot.callbackQuery(/^cft-go:(\d+):(auto|review|custom):(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const aid = parseInt(ctx.match![1], 10);
    const mode = ctx.match![2] as 'auto' | 'review' | 'custom';
    const proposedMax = parseInt(ctx.match![3], 10);
    const params = popCardAnalysis(aid);
    if (!params) {
      await ctx.answerCallbackQuery({ text: 'Analysis expired or already used.' });
      return;
    }
    await ctx.answerCallbackQuery();
    if (mode === 'custom') {
      // Re-stash with the same params; user replies with a number which
      // the text intercept below picks up.
      stashCustomNumberRequest(ctx.chat!.id.toString(), params);
      await ctx.reply('Reply with a number (the max cards to attempt). Cancel with /cancel.');
      return;
    }
    const autoApprove = mode === 'auto';
    await ctx.reply(
      `Drafting up to ${proposedMax} cards into ${params.deck} (${autoApprove ? '⚡ auto' : '👀 review'})…`,
    );
    try {
      await sendCardsFromText(ctx, params.sourceText, {
        deck: params.deck,
        sourceLabel: `Pasted text · ${params.deck}`,
        sourceType: 'text-paste',
        topicHint: params.topicHint,
        maxCards: proposedMax,
        agentId: AGENT_ID,
        chatId: ctx.chat!.id.toString(),
        autoApprove,
        preferDiagrams: params.preferDiagrams,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, deck: params.deck }, 'cards-from-text (confirmed) failed');
      await ctx.reply(`Could not draft cards: ${msg}`);
    }
  });

  // Toggle "Prefer diagrams" on the analyze keyboard. Re-renders the same
  // keyboard with the flag flipped; the stash entry stays alive.
  bot.callbackQuery(/^cft-toggle-diag:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const aid = parseInt(ctx.match![1], 10);
    const entry = _cardAnalysisStash.get(aid);
    if (!entry) {
      await ctx.answerCallbackQuery({ text: 'Analysis expired.' });
      return;
    }
    entry.preferDiagrams = !entry.preferDiagrams;
    await ctx.answerCallbackQuery({ text: `Prefer diagrams: ${entry.preferDiagrams ? 'ON' : 'OFF'}` });
    const a = entry.analysis;
    const diagBtn = entry.preferDiagrams ? `🎨 Prefer diagrams: ON` : `🎨 Prefer diagrams: OFF`;
    const { InlineKeyboard: IK } = await import('grammy');
    const kb = new IK()
      .text(`✅ Generate ~${a.estimatedCards} (auto)`, `cft-go:${aid}:auto:${a.estimatedCards}`)
      .row()
      .text(`👀 Generate ~${a.estimatedCards} (review each)`, `cft-go:${aid}:review:${a.estimatedCards}`)
      .row()
      .text(`🔢 Different number…`, `cft-go:${aid}:custom:0`)
      .row()
      .text(diagBtn, `cft-toggle-diag:${aid}`)
      .row()
      .text('❌ Cancel', `cft-cancel:${aid}`);
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: kb });
    } catch {
      await ctx.reply(`Prefer diagrams now ${entry.preferDiagrams ? 'ON' : 'OFF'}.`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^cft-cancel:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const aid = parseInt(ctx.match![1], 10);
    popCardAnalysis(aid);
    await ctx.answerCallbackQuery({ text: 'Cancelled.' });
    await ctx.reply('Analysis discarded. Re-send /cardsfromtext to try again.');
  });

  // /cardsfromvideo <YouTube URL> <deck> [topic=...] [max=N]
  // Gemini reads the video natively — no yt-dlp/Whisper pipeline on our
  // side. Cards land in the pending queue with Canvas previews. Parallel
  // to /cardsfromtext for the text-input case.
  bot.command('cardsfromvideo', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = (ctx.match?.toString() ?? '').trim();
    if (!raw) {
      await ctx.reply(
        'Usage: /cardsfromvideo <YouTube URL> <deck> [topic=<hint>] [max=<N>]\n' +
          'Example: /cardsfromvideo https://youtu.be/abc123 Bridge::Stayman max=8',
      );
      return;
    }
    // Strip square brackets and parse flags
    let rest = raw.replace(/[\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    let topicHint: string | undefined;
    let maxCards: number | undefined;
    let autoApprove = false;
    const autoMatch = rest.match(/\bauto(?:=(?:1|true|yes))?\b/);
    if (autoMatch) {
      autoApprove = true;
      rest = rest.replace(autoMatch[0], '').trim();
    }
    const topicMatch = rest.match(/\btopic=(\S.*?)(?=\s+\w+=|$)/);
    if (topicMatch) {
      topicHint = topicMatch[1].trim();
      rest = rest.replace(topicMatch[0], '').trim();
    }
    const maxMatch = rest.match(/\bmax=(\d+)\b/);
    if (maxMatch) {
      maxCards = parseInt(maxMatch[1], 10);
      rest = rest.replace(maxMatch[0], '').trim();
      // Per-call cap on Gemini's video API is the same 40 as text. Larger
      // values would require multi-pass calls against the same video; we
      // don't currently re-feed video URLs across passes, so cap at 40.
      if (maxCards > 40) {
        await ctx.reply(`max=${maxCards}: video calls are one-shot — Gemini reads the entire video per call. Capping at 40 cards for this call. Re-run for more (dedup will skip duplicates).`);
        maxCards = 40;
      }
    }
    // Identify the URL — first http(s) token
    const tokens = rest.split(/\s+/).filter(Boolean);
    const urlToken = tokens.find((t) => /^https?:\/\//i.test(t));
    if (!urlToken) {
      await ctx.reply('Need a YouTube URL. Example: /cardsfromvideo https://youtu.be/abc123 Bridge::Stayman');
      return;
    }
    if (!isYouTubeUrl(urlToken)) {
      await ctx.reply(`That doesn't look like a YouTube URL: ${urlToken}`);
      return;
    }
    const deck = tokens.filter((t) => t !== urlToken).join(' ').trim();
    if (!deck) {
      await ctx.reply('Need a deck name. Example: /cardsfromvideo <url> Bridge::Stayman');
      return;
    }

    // Analyze-first flow: when max= is absent, watch the video, propose
    // a count + breakdown, let the user pick. Mirrors /cardsfromtext.
    if (maxCards === undefined) {
      try {
        await ctx.reply(`📺 Watching the video to estimate card yield…`);
        const analysis = await analyzeVideoSource(urlToken, {
          sourceLabel: `YouTube video: ${urlToken}`,
          topicHint,
        });
        const chatIdStr = ctx.chat!.id.toString();
        const aid = stashVideoAnalysis(chatIdStr, {
          videoUrl: urlToken,
          deck,
          topicHint,
          autoApprove,
          analysis,
        });
        const mix = analysis.archetypeMix;
        const mixLine = [
          mix.basic && `${mix.basic} basic`,
          mix.cloze && `${mix.cloze} cloze`,
          mix.definition && `${mix.definition} definition`,
          mix.scenario && `${mix.scenario} scenario`,
          mix.comparison && `${mix.comparison} comparison`,
        ].filter(Boolean).join(' · ');
        const sectionsLine = analysis.sections.length > 0
          ? `\nTopics: ${analysis.sections.slice(0, 6).join(' · ')}`
          : '';
        // Video API is one-shot; cap the proposed count at 40 since we
        // don't multi-pass video URLs.
        const proposed = Math.min(40, analysis.estimatedCards);
        const summaryHtml = [
          `📺 <b>Video analysis</b>`,
          ``,
          `<b>Estimated cards:</b> ~${analysis.estimatedCards}` +
            (proposed < analysis.estimatedCards ? ` (capping at ${proposed} this call; re-run for more, dedup will skip duplicates)` : ''),
          mixLine ? `<b>Mix:</b> ${mixLine}` : '',
          analysis.estimatedDiagrams > 0 ? `<b>Diagrams:</b> ${analysis.estimatedDiagrams} cards likely to benefit` : '<b>Diagrams:</b> probably none needed',
          sectionsLine.trim() ? sectionsLine.trim() : '',
          ``,
          `<i>${analysis.quality}</i>`,
          analysis.recommendation ? `<i>${analysis.recommendation}</i>` : '',
        ].filter(Boolean).join('\n');
        const { InlineKeyboard: IK } = await import('grammy');
        const kb = new IK()
          .text(`✅ Generate ${proposed} (auto)`, `cvf-go:${aid}:auto:${proposed}`)
          .row()
          .text(`👀 Generate ${proposed} (review each)`, `cvf-go:${aid}:review:${proposed}`)
          .row()
          .text(`🔢 Different number…`, `cvf-go:${aid}:custom:0`)
          .row()
          .text('❌ Cancel', `cvf-cancel:${aid}`);
        await ctx.reply(summaryHtml, { parse_mode: 'HTML', reply_markup: kb });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err: msg, deck, url: urlToken }, 'video analysis failed');
        await ctx.reply(`Video analysis failed: ${msg}\nYou can skip analysis by passing max=N explicitly.`);
      }
      return;
    }

    // Express path: explicit max= → straight to generation
    try {
      await sendCardsFromVideo(ctx, urlToken, {
        deck,
        topicHint,
        maxCards,
        agentId: AGENT_ID,
        chatId: ctx.chat!.id.toString(),
        autoApprove,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, deck, url: urlToken }, 'cards-from-video failed');
      await ctx.reply(`Could not draft cards from video: ${msg}`);
    }
  });

  // ── cards-from-video analyze→confirm callback handlers ──────────────

  bot.callbackQuery(/^cvf-go:(\d+):(auto|review|custom):(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const aid = parseInt(ctx.match![1], 10);
    const mode = ctx.match![2] as 'auto' | 'review' | 'custom';
    const proposedMax = parseInt(ctx.match![3], 10);
    const params = popVideoAnalysis(aid);
    if (!params) {
      await ctx.answerCallbackQuery({ text: 'Analysis expired or already used.' });
      return;
    }
    await ctx.answerCallbackQuery();
    if (mode === 'custom') {
      stashVideoCustomNumberRequest(ctx.chat!.id.toString(), params);
      await ctx.reply('Reply with a number (the max cards to attempt, 1-40). Cancel with /cancel.');
      return;
    }
    const autoApprove = mode === 'auto';
    await ctx.reply(
      `Drafting up to ${proposedMax} cards from the video into ${params.deck} (${autoApprove ? '⚡ auto' : '👀 review'})…`,
    );
    try {
      await sendCardsFromVideo(ctx, params.videoUrl, {
        deck: params.deck,
        topicHint: params.topicHint,
        maxCards: proposedMax,
        agentId: AGENT_ID,
        chatId: ctx.chat!.id.toString(),
        autoApprove,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, deck: params.deck, url: params.videoUrl }, 'cards-from-video (confirmed) failed');
      await ctx.reply(`Could not draft cards from video: ${msg}`);
    }
  });

  bot.callbackQuery(/^cvf-cancel:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const aid = parseInt(ctx.match![1], 10);
    popVideoAnalysis(aid);
    await ctx.answerCallbackQuery({ text: 'Cancelled.' });
    await ctx.reply('Video analysis discarded. Re-send /cardsfromvideo to try again.');
  });

  // /importdeck <url-or-attachment> — fetches a .apkg and imports it.
  // Telegram-attached .apkg files are detected by the message:document
  // handler below and routed here automatically — Brian just sends the
  // file with caption "/importdeck" (or no caption).
  bot.command('importdeck', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const arg = (ctx.match?.toString() ?? '').trim();
    if (!arg) {
      await ctx.reply(
        'Usage:\n/importdeck https://ankiweb.net/shared/info/<id>\n' +
          'or attach a .apkg file to a message with caption /importdeck',
      );
      return;
    }
    if (!/^https?:\/\//i.test(arg)) {
      await ctx.reply(
        'For local .apkg files, attach them to a Telegram message instead of pasting a path here.',
      );
      return;
    }
    try {
      await ctx.reply(`Downloading deck from ${arg.slice(0, 80)}…`);
      const result = await importApkg(arg);
      const syncSuffix = result.syncOk ? ' Synced to AnkiWeb.' : ` (sync: ${result.syncError ?? 'unknown'})`;
      await ctx.reply(`✅ Imported deck.${syncSuffix} Open Anki Desktop to see the new cards.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, url: arg }, 'import-deck failed');
      await ctx.reply(`Import failed: ${msg}`);
    }
  });

  // /offerdeck <deck-name> @<tenant> [message...]
  //
  // Export <deck-name> from this tenant's Anki profile and drop it into
  // the recipient tenant's inbox dir along with a JSON sidecar. The
  // recipient's bot watches that dir and DMs the user a Telegram offer
  // with Accept/Decline buttons.
  bot.command('offerdeck', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = (ctx.match?.toString() ?? '').trim();
    if (!raw) {
      const others = listTenants({ excludeSelf: currentTenantSlug() });
      const recipientHint = others.length
        ? `Known recipients: ${others.map((t) => '@' + t).join(', ')}`
        : 'No other tenants found on this host.';
      await ctx.reply(
        'Usage: /offerdeck <deck-name> @<recipient> [optional note]\n' +
          'Example: /offerdeck Bridge::Bidding Principles @jodie here you go\n\n' +
          recipientHint,
      );
      return;
    }
    const atMatch = raw.match(/@([A-Za-z0-9_-]+)/);
    if (!atMatch) {
      await ctx.reply('Recipient required. Append @<tenant> to the command.');
      return;
    }
    const recipient = atMatch[1].toLowerCase();
    const beforeAt = raw.slice(0, atMatch.index!).trim();
    const afterAt = raw.slice(atMatch.index! + atMatch[0].length).trim();
    if (!beforeAt) {
      await ctx.reply('Deck name required before the @recipient.');
      return;
    }
    const deck = beforeAt;
    const note = afterAt || undefined;

    if (!listTenants().includes(recipient)) {
      await ctx.reply(
        `Unknown recipient "@${recipient}". Known tenants: ${listTenants().map((t) => '@' + t).join(', ') || '(none)'}`,
      );
      return;
    }

    try {
      await ctx.reply(`Exporting "${deck}" → @${recipient}…`);
      const result = await offerDeck({ toTenant: recipient, deck, message: note });
      await ctx.reply(
        `✅ Offer sent to @${recipient} (${result.noteCount} note${result.noteCount === 1 ? '' : 's'}).\n` +
          `Their bot will DM them with Accept / Decline.`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, deck, recipient }, 'offerdeck failed');
      await ctx.reply(`Offer failed: ${msg}`);
    }
  });

  // /offerdeck callback handlers (recipient side).
  // Callback data is kept short ("odk-acc:<id>" / "odk-dec:<id>") because
  // Telegram caps callback_data at 64 bytes total.

  async function sendOfferPrompt(rec: OfferRecord): Promise<void> {
    if (!ALLOWED_CHAT_ID) return;
    const { InlineKeyboard: IK } = await import('grammy');
    const kb = new IK()
      .text('✅ Accept', `odk-acc:${rec.id}`)
      .text('❌ Decline', `odk-dec:${rec.id}`);
    const noteSuffix = rec.message ? `\n\nNote: ${rec.message}` : '';
    const text =
      `📚 *@${rec.from}* wants to share a deck with you:\n\n` +
      `*${rec.deck}* (${rec.noteCount} note${rec.noteCount === 1 ? '' : 's'})${noteSuffix}\n\n` +
      `Imported decks land under \`Shared::${rec.from}::\` so they stay distinguishable.`;
    await bot.api
      .sendMessage(ALLOWED_CHAT_ID, text, { parse_mode: 'Markdown', reply_markup: kb })
      .catch((err) => logger.warn({ err, offerId: rec.id }, 'sendOfferPrompt failed'));
  }

  bot.callbackQuery(/^odk-acc:([a-f0-9]+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const offerId = ctx.match![1];
    const rec = readOffer(offerId);
    if (!rec) {
      await ctx.answerCallbackQuery({ text: 'Offer no longer available.' });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Importing…' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    try {
      const result = await acceptOffer(offerId);
      const syncSuffix = result.syncOk ? ' Synced.' : ` (sync: ${result.syncError ?? 'unknown'})`;
      const decks = result.newDecks.length ? result.newDecks.join(', ') : '(no new decks)';
      await ctx.reply(`✅ Imported from @${rec.from}: ${decks}.${syncSuffix}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, offerId, from: rec.from }, 'acceptOffer failed');
      await ctx.reply(`Import failed: ${msg}\n\nThe offer is still in your inbox; you can retry.`);
    }
  });

  bot.callbackQuery(/^odk-dec:([a-f0-9]+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const offerId = ctx.match![1];
    const rec = readOffer(offerId);
    declineOffer(offerId);
    await ctx.answerCallbackQuery({ text: 'Declined.' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    if (rec) {
      await ctx.reply(`Declined offer from @${rec.from} ("${rec.deck}").`);
    }
  });

  // ── Inbox watcher (recipient side) ────────────────────────────────
  // Each tenant's bot watches its own inbox dir. On startup, surface any
  // offers that arrived while the bot was down. fs.watch fires on file
  // CREATE for new offers; we re-check existence before reading because
  // fs.watch reports the .apkg landing too (and the JSON arrives via an
  // atomic tmp+rename, so we explicitly filter for .json suffix).
  //
  // Main process only: sub-agents would redundantly watch the same inbox, and
  // the declaration-collection pass (setup:plugins, isMainProcess=false) would
  // otherwise spin up a watcher against a bogus "unknown" tenant dir.
  if (isMainProcess && ALLOWED_CHAT_ID) {
    try {
      const inboxDir = offerInboxDir(currentTenantSlug());
      const pending = listPendingOffers();
      if (pending.length > 0) {
        logger.info({ count: pending.length }, 'offerdeck: surfacing %d pending offer(s) from inbox on boot', pending.length);
        for (const rec of pending) {
          await sendOfferPrompt(rec);
        }
      }
      const seenIds = new Set<string>(pending.map((r) => r.id));
      fs.watch(inboxDir, { persistent: false }, (eventType, filename) => {
        if (!filename || !filename.endsWith('.json')) return;
        if (filename.endsWith('.json.tmp')) return;
        const id = filename.slice(0, -5);
        if (seenIds.has(id)) return;
        // fs.watch can fire before the rename completes on some filesystems;
        // a small delay keeps us out of the race without polling.
        setTimeout(() => {
          const rec = readOffer(id);
          if (!rec) return;
          seenIds.add(id);
          sendOfferPrompt(rec).catch((err) =>
            logger.warn({ err, offerId: id }, 'offerdeck watcher: sendOfferPrompt failed'),
          );
        }, 200);
      });
      logger.info({ inboxDir }, 'offerdeck: inbox watcher started');
    } catch (err: unknown) {
      logger.warn({ err }, 'offerdeck: failed to start inbox watcher');
    }
  }

  // /cardsfromdoc <absolute-path> [deck=<n>] [topic=<hint>] [max=<N>]
  // (Legacy /cardsfromdoc and /importdave removed — superseded by /importdoc
  // which prompts for deck disposition. Brian was one session into them;
  // no muscle memory built. /importdoc covers both cases via auto-detect.)

  // /importdoc <absolute-path>
  //
  // Unified doc-import flow. Detects format (Dave-KB-formatted HTML vs
  // generic HTML/MD/text) and prompts: Add / New / Replace / Cancel.
  // On Add or Replace, lists existing decks. On New, asks for a name
  // (intercepted by the message:text handler below). Once the deck is
  // resolved, runs the matching importer.
  //
  // Replaces the old /cardsfromdoc and /importdave commands (those were
  // path+flag style with no disposition prompts).
  bot.command('importdoc', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = (ctx.match?.toString() ?? '').trim();
    if (!raw) {
      await ctx.reply('Usage: /importdoc <absolute-path-to-html-md-or-txt>');
      return;
    }
    if (!raw.startsWith('/')) {
      await ctx.reply('Path must be absolute (start with /).');
      return;
    }
    try {
      const staged = beginDocImport({
        chatId: ctx.chat!.id.toString(),
        agentId: AGENT_ID,
        docPath: raw,
      });
      await ctx.reply(summarizeDocForUser(staged), {
        parse_mode: 'Markdown',
        reply_markup: actionPickKeyboard(staged.staging_id),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, path: raw }, 'importdoc failed at staging');
      await ctx.reply(`Could not stage import: ${msg}`);
    }
  });

  // ── /importdoc callback handlers ────────────────────────────────

  bot.callbackQuery(/^dimp-action:(\d+):(add|new|replace)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const stagingId = parseInt(ctx.match![1], 10);
    const action = ctx.match![2] as 'add' | 'new' | 'replace';
    await ctx.answerCallbackQuery();
    const staging = getDocImport(stagingId);
    if (!staging || staging.state === 'completed' || staging.state === 'cancelled') {
      await ctx.reply('That import is no longer active. Start over with /importdoc.');
      return;
    }
    updateDocImport(stagingId, { action });

    if (action === 'new') {
      updateDocImport(stagingId, { state: 'awaiting-name' });
      await ctx.reply(
        'Reply with the deck name (e.g. `Bridge::DaveSystem`). Use `::` for sub-decks. Send /cancel to abort.',
        { parse_mode: 'Markdown' },
      );
      return;
    }

    // Add or Replace — fetch existing decks and ask user to pick
    try {
      updateDocImport(stagingId, { state: 'awaiting-deck-pick' });
      const decks = await listExistingDecks();
      await ctx.reply(
        action === 'replace'
          ? 'Pick the deck to replace:'
          : 'Pick the deck to add cards to:',
        { reply_markup: deckPickKeyboard(stagingId, decks) },
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, stagingId }, 'importdoc deck-list failed');
      await ctx.reply(`Could not list decks: ${msg}`);
      updateDocImport(stagingId, { state: 'cancelled' });
    }
  });

  bot.callbackQuery(/^dimp-deck:(\d+):(.+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const stagingId = parseInt(ctx.match![1], 10);
    const deck = ctx.match![2];
    await ctx.answerCallbackQuery({ text: `Target: ${deck}` });
    const staging = getDocImport(stagingId);
    if (!staging || staging.state === 'completed' || staging.state === 'cancelled') {
      await ctx.reply('That import is no longer active.');
      return;
    }
    updateDocImport(stagingId, { targetDeck: deck, state: 'awaiting-mode' });
    await ctx.reply(`Target deck: "${deck}". How should I commit the cards?`, {
      reply_markup: modePickKeyboard(stagingId),
    });
  });

  bot.callbackQuery(/^dimp-mode:(\d+):(auto|review)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const stagingId = parseInt(ctx.match![1], 10);
    const mode = ctx.match![2] as 'auto' | 'review';
    await ctx.answerCallbackQuery({
      text: mode === 'auto' ? 'Auto-importing…' : 'Generating previews…',
    });
    const staging = getDocImport(stagingId);
    if (!staging || staging.state === 'completed' || staging.state === 'cancelled') {
      await ctx.reply('That import is no longer active.');
      return;
    }
    if (!staging.target_deck) {
      await ctx.reply('No deck selected for this import. Start over with /importdoc.');
      return;
    }
    updateDocImport(stagingId, { reviewMode: mode, state: 'executing' });
    if (mode === 'auto') {
      await ctx.reply(`Generating cards from "${staging.doc_path.split('/').pop()}" — this may take a minute…`);
    }
    try {
      await executeDocImport(ctx, stagingId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, stagingId }, 'importdoc execute failed');
      await ctx.reply(`Import failed: ${msg}`);
      updateDocImport(stagingId, { state: 'cancelled' });
    }
  });

  bot.callbackQuery(/^dimp-cancel:(\d+)$/, async (ctx) => {
    if (!ctx.chat || !isAuthorised(ctx.chat.id)) return;
    const stagingId = parseInt(ctx.match![1], 10);
    await ctx.answerCallbackQuery({ text: 'Cancelled.' });
    updateDocImport(stagingId, { state: 'cancelled' });
    await ctx.reply('Import cancelled.');
  });

  // /previewcard <id> — re-send the preview for a pending card
  bot.command('previewcard', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    if (await replyIfLocked(ctx)) return;
    const raw = (ctx.match?.toString() ?? '').trim();
    if (!/^\d+$/.test(raw)) {
      await ctx.reply('Usage: /previewcard <id>');
      return;
    }
    const id = parseInt(raw, 10);
    const card = getPendingCard(id);
    if (!card) {
      await ctx.reply(`Pending card ${id} not found.`);
      return;
    }
    await sendPendingPreview(ctx, card);
  });

  // /cancel — abort any pending /importdoc flow waiting for a deck name
  bot.command('cancel', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    const chatIdStr = ctx.chat!.id.toString();
    const active = getActiveDocImport(chatIdStr);
    if (active) {
      updateDocImport(active.id, { state: 'cancelled' });
      await ctx.reply('Import cancelled.');
    } else {
      await ctx.reply('Nothing to cancel.');
    }
  });

  // /card_help — list every Anki / flashcard command with usage examples.
  bot.command('card_help', async (ctx) => {
    if (!isAuthorised(ctx.chat!.id)) return;
    const msg = [
      '<b>📇 Anki card commands</b>',
      '',
      '<b>Make cards from a source</b>',
      '<code>/cardsfromtext &lt;deck&gt; [topic=...] [max=N] [auto=1]</code>',
      '  &lt;paste your text below on a new line&gt;',
      '',
      '  <b>Default flow (analyze first):</b> Send without max= and the bot',
      '  analyzes the source and proposes an estimated count + archetype mix.',
      '  You tap a button to commit:',
      '    [✅ Generate ~N (auto)] — generates and commits without per-card approval',
      '    [👀 Generate ~N (review each)] — generates and shows previews for approval',
      '    [🔢 Different number…] — type a custom count',
      '    [❌ Cancel]',
      '  Example:',
      '  <code>/cardsfromtext Bridge::Stayman topic=responses</code>',
      '  &lt;source text...&gt;',
      '',
      '  <b>Express flow:</b> pass max= to skip analysis and go straight to',
      '  generation. Pass auto=1 to also skip per-card approval.',
      '  Example:',
      '  <code>/cardsfromtext Bridge::Stayman max=8 auto=1</code>',
      '  &lt;source text...&gt;',
      '',
      '<code>/cardsfromvideo &lt;YouTube URL&gt; &lt;deck&gt; [topic=...] [max=N] [auto=1]</code>',
      '  Gemini reads the video natively. Cards include timestamp citations.',
      '',
      '  <b>Default flow (analyze first):</b> Send without max= and Gemini',
      '  watches the video to estimate card yield + archetype mix. You tap',
      '  a button to commit (auto / review / different number / cancel).',
      '',
      '  Example:',
      '  <code>/cardsfromvideo https://youtu.be/abc123 Bridge::DaveSystem</code>',
      '',
      '  <b>Express flow:</b>',
      '  <code>/cardsfromvideo https://youtu.be/abc123 Bridge::Stayman max=20 auto=1</code>',
      '',
      '<code>/importdoc &lt;absolute-path&gt;</code>',
      '  Import an MD / HTML / TXT file. Bot will ask: Add to existing deck,',
      '  Create new deck, or Replace existing → then ⚡Auto-import vs 👀Review each.',
      '  Example:',
      '  <code>/importdoc /Users/you/Downloads/dave-bidding.md</code>',
      '',
      '<code>/importdeck &lt;ankiweb-url or .apkg attachment&gt;</code>',
      '  Install an existing Anki deck. No LLM, no approval — straight in.',
      '',
      '<code>/offerdeck &lt;deck-name&gt; @&lt;recipient&gt; [note]</code>',
      '  Share one of your decks with another tenant on this host. They get',
      '  a Telegram prompt with Accept / Decline. Imported decks land under',
      '  <code>Shared::&lt;you&gt;::&lt;deck&gt;</code> on their side.',
      '  Example: <code>/offerdeck Bridge::Bidding Principles @jodie</code>',
      '',
      '<code>/newcard &lt;deck&gt;</code>',
      '  front: &lt;question&gt;',
      '  back: &lt;answer&gt;',
      '  Manually propose ONE card.',
      '',
      '<b>Review &amp; manage pending cards</b>',
      '<code>/pending</code> — list cards awaiting approval (with IDs)',
      '<code>/previewcard &lt;id&gt;</code> — re-send the Canvas preview for a card',
      '<code>/editcard &lt;id&gt;</code> — edit a pending card\'s fields',
      '  front: &lt;new question&gt;',
      '  back: &lt;new answer&gt;',
      '<code>/cancel</code> — abort an in-flight <code>/importdoc</code> flow',
      '',
      '<b>Per-card buttons</b> (under every Canvas preview)',
      '✅ Approve — commit the card to your Anki collection',
      '✏️ Edit — change the fields before committing',
      '❌ Reject — discard this draft',
      '🔍 Open in Canvas — view full size in the Canvas Mini App',
      '',
      '<b>Tips</b>',
      '• Deck names use <code>::</code> for hierarchy: <code>Bridge::Conventions::Stayman</code>',
      '• Append <code>auto=1</code> (or <code>auto</code>) to skip approval and commit straight to Anki',
      '• <code>/cardsfromtext</code> with <code>max=N</code> &gt; 40 iterates: multiple Gemini calls until N cards or source exhausted (dedup tells us when to stop). Ceiling is 600.',
      '• <code>/cardsfromvideo</code> is one-shot per call, capped at 40 cards. Re-run for more.',
      '• Auto-generated diagrams appear when content is spatial / structural',
      '• Cards dedup by content hash — re-sending the same source skips duplicates',
    ].join('\n');
    await ctx.reply(msg, { parse_mode: 'HTML' });
  });

  // ── Anki message-router interrupts ──────────────────────────────────
  // Runs before core's message:text handler (plugins load first). Owns the
  // anki custom-number / doc-import-name reply state; falls through via next()
  // for anything it doesn't handle, and defers to core when locked.
  bot.on('message:text', async (ctx, next) => {
    const text = ctx.message.text;
    if (text.startsWith('/')) return next();
    if (isLocked()) return next();
    const chatIdStr = ctx.chat!.id.toString();

    // After analysis, if the user tapped "Different number…", they reply
    // with a positive integer. We pick it up here and fire generation.
    const customWaiting = popCustomNumberRequest(chatIdStr);
    if (customWaiting && !text.startsWith('/')) {
      const n = parseInt(text.trim(), 10);
      if (!Number.isFinite(n) || n < 1 || n > 600) {
        await ctx.reply('Need a positive integer between 1 and 600. Try again or /cancel.');
        // Re-stash so they can retry
        stashCustomNumberRequest(chatIdStr, customWaiting);
        return;
      }
      try {
        const modeLabel = customWaiting.autoApprove ? '⚡ auto' : '👀 review';
        await ctx.reply(`Drafting up to ${n} cards into ${customWaiting.deck} (${modeLabel})…`);
        await sendCardsFromText(ctx, customWaiting.sourceText, {
          deck: customWaiting.deck,
          sourceLabel: `Pasted text · ${customWaiting.deck}`,
          sourceType: 'text-paste',
          topicHint: customWaiting.topicHint,
          maxCards: n,
          agentId: AGENT_ID,
          chatId: chatIdStr,
          autoApprove: customWaiting.autoApprove,
          preferDiagrams: customWaiting.preferDiagrams,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err: msg, deck: customWaiting.deck }, 'cards-from-text (custom-N) failed');
        await ctx.reply(`Could not draft cards: ${msg}`);
      }
      return;
    }

    // Mirror of the above for /cardsfromvideo custom-number replies.
    const videoCustomWaiting = popVideoCustomNumberRequest(chatIdStr);
    if (videoCustomWaiting && !text.startsWith('/')) {
      const n = parseInt(text.trim(), 10);
      if (!Number.isFinite(n) || n < 1 || n > 40) {
        await ctx.reply('Need a positive integer between 1 and 40 (video API caps per call). Try again or /cancel.');
        stashVideoCustomNumberRequest(chatIdStr, videoCustomWaiting);
        return;
      }
      try {
        const modeLabel = videoCustomWaiting.autoApprove ? '⚡ auto' : '👀 review';
        await ctx.reply(`Drafting up to ${n} cards from the video into ${videoCustomWaiting.deck} (${modeLabel})…`);
        await sendCardsFromVideo(ctx, videoCustomWaiting.videoUrl, {
          deck: videoCustomWaiting.deck,
          topicHint: videoCustomWaiting.topicHint,
          maxCards: n,
          agentId: AGENT_ID,
          chatId: chatIdStr,
          autoApprove: videoCustomWaiting.autoApprove,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err: msg, deck: videoCustomWaiting.deck, url: videoCustomWaiting.videoUrl }, 'cards-from-video (custom-N) failed');
        await ctx.reply(`Could not draft cards from video: ${msg}`);
      }
      return;
    }

    // ── /importdoc deck-name reply intercept ────────────────────────
    // If we're waiting for the user to name a new deck after they tapped
    // "Create new deck", the very next text message is the deck name.
    // Take it, set target_deck, execute the import, return early so the
    // agent never sees this turn.
    const docImportWaiting = getActiveDocImport(chatIdStr);
    if (docImportWaiting && docImportWaiting.state === 'awaiting-name' && !text.startsWith('/')) {
      const deckName = text.trim();
      if (!/^[A-Za-z][\w:: -]*$/.test(deckName) || deckName.length > 200) {
        await ctx.reply(
          'Invalid deck name. Use letters/digits/spaces/`::` separator (e.g. `Bridge::DaveSystem`). Send /cancel to abort.',
        );
        return;
      }
      updateDocImport(docImportWaiting.id, { targetDeck: deckName, state: 'awaiting-mode' });
      await ctx.reply(`Got it — target deck "${deckName}". How should I commit the cards?`, {
        reply_markup: modePickKeyboard(docImportWaiting.id),
      });
      return;
    }


    return next();
  });
  // ── .apkg upload auto-routing ───────────────────────────────────────
  // Runs before core's message:document handler. Checks filename/caption
  // (no download) and only intercepts .apkg imports; everything else falls
  // through to core via next().
  bot.on('message:document', async (ctx, next) => {
    if (!isAuthorised(ctx.chat!.id)) return next();
    if (isLocked()) return next();
    const doc = ctx.message.document;
    const filename = doc.file_name ?? 'file';
    const caption = (ctx.message.caption ?? '').trim();
    const isApkg = filename.toLowerCase().endsWith('.apkg');
    const wantsImport = caption.startsWith('/importdeck') || (isApkg && caption === '');
    if (!(isApkg && wantsImport)) return next();

    const localPath = await downloadMedia(activeBotToken, doc.file_id, filename);
    const fsPromises = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const safeBasename = pathMod.basename(filename).replace(/[^A-Za-z0-9._-]/g, '_');
    const tmpPath = pathMod.join(osMod.tmpdir(), `claudeclaw-tg-import-${Date.now()}-${safeBasename}`);
    let movedToTmp = false;
    try {
      try { fsPromises.renameSync(localPath, tmpPath); movedToTmp = true; }
      catch { fsPromises.copyFileSync(localPath, tmpPath); fsPromises.unlinkSync(localPath); movedToTmp = true; }
      await ctx.reply(`Importing ${filename}…`);
      const result = await importApkg(tmpPath, { cleanupTmp: true });
      const newDeckList = result.newDecks.length > 0
        ? `\nNew deck(s): ${result.newDecks.slice(0, 5).join(', ')}${result.newDecks.length > 5 ? '…' : ''}`
        : '';
      const syncSuffix = result.syncOk ? ' Synced to AnkiWeb.' : ` (sync: ${result.syncError ?? 'unknown'})`;
      await ctx.reply(`✅ Imported ${filename}.${syncSuffix}${newDeckList}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, filename }, 'apkg attachment import failed');
      await ctx.reply(`Import failed: ${msg}`);
      if (!movedToTmp) { try { fsPromises.unlinkSync(localPath); } catch {} }
    }
  });
}
