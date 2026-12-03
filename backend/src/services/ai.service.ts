import { GoogleGenAI } from '@google/genai';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { extractTextFromPdf } from './pdf.service.js';
import { logger } from '../utils/logger.js';

export interface ExtractedClause {
  clauseType: string;
  rawText: string;
  pageNumber: number | null;
  numberOfDays: number | null;
  dayType: 'calendar' | 'business' | null;
  confidence: number;
  boundingBox: { x: number; y: number; width: number; height: number } | null;
}

export interface ExtractionResult {
  clauses: ExtractedClause[];
  model: string;
  tokensUsed: number;
}

const ExtractedClauseSchema = z.object({
  clauseType: z.string().catch('contingency_clause'),
  rawText: z.string().catch(''),
  pageNumber: z.number().nullable().optional().catch(null),
  numberOfDays: z.number().nullable().optional().catch(null),
  dayType: z.enum(['calendar', 'business']).nullable().optional().catch(null),
  confidence: z.number().nullable().optional().catch(0.9),
  boundingBox: z.any().nullable().optional().catch(null),
});

const GeminiResponseSchema = z.object({
  clauses: z.array(ExtractedClauseSchema).catch([]),
});

const responseJsonSchema = {
  type: 'object',
  properties: {
    clauses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          clauseType: { type: 'string' },
          rawText: { type: 'string' },
          pageNumber: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          numberOfDays: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          dayType: { anyOf: [{ type: 'string', enum: ['calendar', 'business'] }, { type: 'null' }] },
          confidence: { type: 'number' },
          boundingBox: { anyOf: [{ type: 'object' }, { type: 'null' }] },
        },
        required: ['clauseType', 'rawText'],
      },
    },
  },
  required: ['clauses'],
} as const;

const EXTRACTION_PROMPT = `Analyze this real-estate purchase agreement and extract ALL contingency clauses, obligations, and deadlines (e.g., inspection, financing, loan approval, appraisal, title review, HOA documents, sale of buyer's property, hazard insurance, earnest money deposit, disclosures).

For each clause found:
1. clauseType: a short snake_case identifier (e.g. inspection_contingency, financing_contingency, appraisal_contingency, title_review).
2. rawText: the exact text passage from the contract establishing the deadline or contingency.
3. pageNumber: 1-based page number where the clause appears (if known, else null).
4. numberOfDays: the positive integer number of days stated for the deadline (e.g. 10, 14, 21, 30).
5. dayType: "calendar" or "business" (default to "calendar" if unspecified).
6. confidence: a score from 0.0 to 1.0 indicating confidence in extraction.
7. boundingBox: null.

If no qualifying contingencies exist in the contract, return {"clauses": []}. Do not invent details not present in the document.`;

const CLAUSE_HEURISTIC_RULES: Array<{ clauseType: string; pattern: RegExp }> = [
  { clauseType: 'earnest_money_deposit', pattern: /\b(?:earnest\s+money|initial\s+deposit|token\s+advance|emd)\b/i },
  { clauseType: 'physical_inspection_contingency', pattern: /\b(?:inspection|physical\s+inspection|home\s+inspection|due\s+diligence)\b/i },
  { clauseType: 'home_loan_contingency', pattern: /\b(?:financing|home\s+loan|loan\s+approval|loan\s+sanction|mortgage\s+commitment|loan\s+contingency)\b/i },
  { clauseType: 'appraisal_contingency', pattern: /\b(?:appraisal|appraised\s+value)\b/i },
  { clauseType: 'title_review', pattern: /\b(?:title\s+review|title\s+commitment|preliminary\s+title|title\s+examination|satisfaction\s+with\s+the\s+title)\b/i },
  { clauseType: 'encumbrance_certificate', pattern: /\b(?:encumbrance\s+certificate|encumbrances)\b/i },
  { clauseType: 'khata_and_tax_documents', pattern: /\b(?:khata|tax\s+paid\s+receipts)\b/i },
  { clauseType: 'rera_and_approvals', pattern: /\b(?:rera|approved\s+plan)\b/i },
  { clauseType: 'hoa_documents', pattern: /\b(?:hoa|homeowners?\s+association|condo\s+documents?)\b/i },
  { clauseType: 'disclosures', pattern: /\b(?:seller\s+disclosure|property\s+disclosure|disclosures?)\b/i },
  { clauseType: 'sale_of_buyers_property', pattern: /\b(?:sale\s+of\s+buyer'?s?\s+property|home\s+sale\s+contingency)\b/i },
  { clauseType: 'hazard_insurance', pattern: /\b(?:hazard\s+insurance|homeowners?\s+insurance)\b/i },
  { clauseType: 'registration_of_sale_deed', pattern: /\b(?:sale\s+deed|sub-registrar|registration)\b/i },
  { clauseType: 'possession', pattern: /\b(?:vacant\s+and\s+peaceful\s+possession|possession\s+of\s+the\s+property)\b/i },
];

/** Deterministic regex fallback when Gemini is unavailable or rate-limited. */
function extractClausesHeuristic(text: string): ExtractedClause[] {
  const sentences = text.split(/(?<=[.!?;\n])\s+/).map((s) => s.trim()).filter(Boolean);
  const found: ExtractedClause[] = [];
  const seenTypes = new Set<string>();

  for (const sentence of sentences) {
    const daysMatch = sentence.match(/\b(\d{1,3})\s*(?:\([a-z\s-]+\)\s*)?(calendar|business)?\s*days?\b/i);
    if (!daysMatch) continue;
    const numberOfDays = parseInt(daysMatch[1]!, 10);
    if (!Number.isFinite(numberOfDays) || numberOfDays <= 0 || numberOfDays > 365) continue;

    const dayType: 'calendar' | 'business' =
      daysMatch[2]?.toLowerCase() === 'business' ? 'business' : 'calendar';

    for (const rule of CLAUSE_HEURISTIC_RULES) {
      if (seenTypes.has(rule.clauseType)) continue;
      if (rule.pattern.test(sentence)) {
        seenTypes.add(rule.clauseType);
        found.push({
          clauseType: rule.clauseType,
          rawText: sentence.replace(/\u0000/g, '').slice(0, 600),
          pageNumber: 1,
          numberOfDays,
          dayType,
          confidence: 0.72,
          boundingBox: null,
        });
        break;
      }
    }
  }

  return found;
}

/** Extract validated contingency data directly from a local PDF with Gemini. */
export async function extractClausesFromPdf(filePath: string): Promise<ExtractionResult> {
  const apiKey = process.env['GEMINI_API_KEY'];
  const pdfTextResult = await extractTextFromPdf(filePath);
  const hasTextLayer = pdfTextResult.text.trim().length > 50;

  if (!apiKey) {
    if (hasTextLayer) {
      logger.warn('[Gemini] GEMINI_API_KEY missing; using deterministic heuristic clause fallback');
      return { clauses: extractClausesHeuristic(pdfTextResult.text), model: 'heuristic-fallback', tokensUsed: 0 };
    }
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const envModel = process.env['GEMINI_MODEL'];
  const candidateModels = Array.from(new Set([
    envModel,
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
  ].filter(Boolean) as string[]));

  const ai = new GoogleGenAI({ apiKey });

  logger.info(`[Gemini] Extracting contingency clauses from ${filePath} (${pdfTextResult.text.length} chars text layer)`);

  const promptContents: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];

  if (hasTextLayer) {
    // Fast path: text layer is already extracted locally in milliseconds!
    promptContents.push({
      text: `DOCUMENT TEXT LAYER:\n${pdfTextResult.text.slice(0, 50000)}`,
    });
  } else {
    // Scanned image fallback: read base64 binary for multimodal vision OCR
    const pdfData = await readFile(filePath, { encoding: 'base64' });
    promptContents.push({
      inlineData: { mimeType: 'application/pdf', data: pdfData },
    });
  }

  promptContents.push({ text: EXTRACTION_PROMPT });

  let lastError: unknown = null;

  for (const model of candidateModels) {
    try {
      logger.info(`[Gemini] Attempting extraction with model: ${model}`);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25_000);
      const response = await Promise.race([
        ai.models.generateContent({
          model,
          contents: promptContents,
          config: {
            responseMimeType: 'application/json',
            responseJsonSchema,
            temperature: 0,
            abortSignal: controller.signal,
          },
        }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(new Error(`Gemini request timed out after 25s for model ${model}`));
          });
        }),
      ]).finally(() => clearTimeout(timeoutId));

      if (!response.text) throw new Error('Gemini returned no extraction result');

      const cleanedText = response.text
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();

      const rawParsed = JSON.parse(cleanedText);
      const parsed = GeminiResponseSchema.parse(rawParsed);

      const sanitizedClauses: ExtractedClause[] = parsed.clauses.map((c) => ({
        clauseType: (c.clauseType || 'contingency_clause').toLowerCase().replace(/[^a-z0-9_]/g, '_'),
        rawText: (c.rawText || 'Contingency clause').replace(/\u0000/g, ''),
        pageNumber: typeof c.pageNumber === 'number' && c.pageNumber > 0 ? c.pageNumber : null,
        numberOfDays: typeof c.numberOfDays === 'number' && c.numberOfDays > 0 ? c.numberOfDays : null,
        dayType: c.dayType === 'business' ? 'business' : (c.numberOfDays ? 'calendar' : null),
        confidence: typeof c.confidence === 'number' ? Math.min(1, Math.max(0, c.confidence)) : 0.9,
        boundingBox: null,
      }));

      const tokensUsed = response.usageMetadata?.totalTokenCount ?? 0;
      logger.info(`[Gemini] Extracted ${sanitizedClauses.length} contingency clauses using ${model}`);
      return { clauses: sanitizedClauses, model, tokensUsed };
    } catch (err: unknown) {
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(`[Gemini] Model ${model} failed (${errMsg.slice(0, 120)}), trying next candidate model...`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  if (hasTextLayer) {
    const heuristicClauses = extractClausesHeuristic(pdfTextResult.text);
    logger.warn(`[Gemini] All candidate models failed; returning ${heuristicClauses.length} heuristic clauses`);
    return { clauses: heuristicClauses, model: 'heuristic-fallback', tokensUsed: 0 };
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
