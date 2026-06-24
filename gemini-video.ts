/**
 * Gemini video helper — Anki-only. Lives in the plugin (not core gemini.ts) so
 * the plugin stays portable to a vanilla ClaudeClaw. It owns its own GoogleGenAI
 * client; the generic text/JSON helpers (generateContent, parseJsonResponse)
 * still come from core gemini.
 */
import { GoogleGenAI } from '@google/genai';

import { GOOGLE_API_KEY } from '../../dist/config.js';
import { logger } from '../../dist/logger.js';
import { requireEnabled } from '../../dist/kill-switches.js';

let client: GoogleGenAI | null = null;
function getClient(): GoogleGenAI {
  if (client) return client;
  if (!GOOGLE_API_KEY) {
    throw new Error('GOOGLE_API_KEY is not set. Add it to .env for card generation.');
  }
  client = new GoogleGenAI({ apiKey: GOOGLE_API_KEY });
  return client;
}

/** Generate JSON content from a video URL via Gemini's native video API. */
export async function generateContentFromVideo(
  prompt: string,
  videoUrl: string,
  model = 'gemini-2.5-flash',
): Promise<string> {
  requireEnabled('LLM_SPAWN_ENABLED');
  if (!GOOGLE_API_KEY) return '';
  const ai = getClient();
  try {
    const response = await ai.models.generateContent({
      model,
      contents: [
        {
          parts: [
            { fileData: { fileUri: videoUrl, mimeType: 'video/*' } },
            { text: prompt },
          ],
        },
      ],
      config: { temperature: 0.1, responseMimeType: 'application/json' },
    });
    if (!response.text) {
      logger.warn({ model, videoUrl }, 'Gemini returned empty video response');
      return '';
    }
    return response.text;
  } catch (err) {
    logger.error({ err, model, videoUrl }, 'Gemini video generateContent failed');
    throw err;
  }
}
