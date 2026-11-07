import Anthropic from '@anthropic-ai/sdk';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { pgis, query } from '@ssil/db';
import { config } from '../config.js';
import { CORPUS_INSTRUCTIONS, sharedTools, toolsByName } from '../tools.js';
import { outcomeFor, recordSearch } from '../searchlog.js';
import { geminiToolLoop, type ToolLoopResult } from '../gemini.js';

/**
 * Smart search.
 *
 * The ordinary search box needs the right words. This one takes a sentence —
 * "אין לי כסף לאוכל ואני בתל אביב" — and works out which categories it means
 * before searching, which is the step the person is currently expected to do in
 * their head.
 *
 * It runs on exactly the tools the MCP server exposes, called server-side: the
 * browser cannot speak MCP, and an API key must never reach it. So the same
 * operations an assistant would perform over MCP are performed here on the
 * visitor's behalf, and the answer comes back with the real service cards
 * attached rather than as prose about them.
 *
 * Two things it deliberately does not do. It does not invent services: every
 * card shown is one the tools returned, looked up again from the database by id.
 * And it does not replace the plain search — an LLM in the path of someone in
 * distress is a dependency, so the ordinary box stays, always works, and stays
 * first.
 */
export const smartRouter: Router = Router();

export const MODEL = 'claude-opus-5';

/**
 * A public endpoint that costs money per call needs a ceiling. Held in memory
 * rather than the database: it is a throttle, not an audit trail, and losing it
 * on restart is fine.
 */
const RATE_LIMIT_PER_HOUR = 20;
const buckets = new Map<string, { count: number; resetAt: number }>();

export function overLimit(key: string): boolean {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + 3600_000 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_HOUR;
}

// The map would otherwise grow without bound behind a proxy.
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) if (bucket.resetAt < now) buckets.delete(key);
}, 600_000).unref();

export const RequestSchema = z.object({
  q: z.string().min(2).max(500),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  lang: z.enum(['he', 'ar', 'ru', 'en']).default('he'),
  /**
   * How the answer is shaped.
   *
   * 'brief' is a caption over a list of cards: the cards are the result, and a
   * paragraph repeating them would waste the space. 'prose' is the other way
   * round — the writing is the result, so it has to carry the address, the
   * number to call and what it costs, because there is nothing underneath it
   * doing that job.
   */
  format: z.enum(['brief', 'prose']).default('brief'),
});

const CLOSING = {
  brief: [
    'Then reply with a short paragraph — three sentences at most — in the language the person',
    'wrote in. Say what you understood them to need and what you found. Do not list the services:',
    'they are shown to the person as cards underneath your answer, so listing them repeats what',
    'they can already see. If the corpus has little for this need, say so plainly.',
  ],
  prose: [
    'Then write the answer itself, in the language the person wrote in. Nothing is shown underneath',
    'it — what you write is the whole of what they get, so it has to be enough to act on.',
    '',
    'Open with one sentence saying what you understood them to need. Then take the services worth',
    'their time — usually three to six, fewer if the corpus genuinely has less — and give each one',
    'a short paragraph of its own carrying:',
    '  - what it is and who runs it,',
    '  - where to go: the street address, or that it is available anywhere in the country,',
    '  - the number to call, written in full so it can be dialled,',
    '  - whatever decides if it is for them: who it is for, what it costs, how to apply.',
    '',
    'search_services returns all of that already. Do not call get_service once per result to',
    'assemble it.',
    '',
    'Leave out what the record does not have rather than filling it in, and say so where it',
    'matters: "there is no phone number on this record" is useful, an invented number is',
    'dangerous. Where a service runs in many places, say so and name the nearest, rather than',
    'implying it exists only in the town that happened to come back.',
    '',
    'Close with one line on what to do first, and that it is worth calling before travelling',
    'because these records can be out of date.',
  ],
};

const SYSTEM = [
  CORPUS_INSTRUCTIONS,
  '',
  'You are helping someone find social services in Israel. They have typed a sentence about',
  'their situation rather than a category name.',
  '',
  'Work like this:',
  '1. If the message suggests immediate danger — violence, self-harm, a child at risk — call',
  '   emergency_lines first and put those numbers at the top of your answer.',
  '2. Use find_taxonomy to turn what they described into response and situation ids. Prefer ids',
  '   with a high card_count; a category with none is a dead end.',
  '3. Call search_services with those ids, and with the location if one was given.',
  '4. If the first search returns nothing, broaden: drop the situation filter, or move up to a',
  '   parent category. Do not give up after one attempt.',
  '',
  'Never invent a service, a phone number or an address; everything you say comes from the tools.',
  '',
  'Write plainly, the way you would speak to someone who is tired and worried. No bureaucratic',
  'register, no headings, no markdown tables.',
  '__CLOSING__',
].join('\n');

/** The prompt for one shape of answer. */
function systemFor(format: 'brief' | 'prose'): string {
  return SYSTEM.replace('__CLOSING__', ['', ...CLOSING[format]].join('\n'));
}

/** Zod shapes are what MCP wants; the Messages API wants JSON Schema. */
const anthropicTools: Anthropic.Tool[] = sharedTools.map((tool) => ({
  name: tool.name,
  description: tool.description,
  input_schema: z.toJSONSchema(z.object(tool.schema)) as Anthropic.Tool.InputSchema,
}));

export interface Interpretation {
  responses: { id: string; name: string }[];
  situations: { id: string; name: string }[];
  city?: string;
}

smartRouter.post('/smart-search', (req: Request, res: Response) => {
  const started = Date.now();
  void handle(req, res, started).catch((err: Error) => {
    console.error('[error] smart search:', err.stack ?? err.message);
    // The searches that throw are the ones an administrator most needs to see,
    // and until this line they were the only ones that left no trace at all.
    recordSearch({
      kind: 'smart',
      outcome: 'error',
      query: typeof (req.body as { q?: unknown })?.q === 'string' ? (req.body as { q: string }).q : null,
      lang: typeof (req.body as { lang?: unknown })?.lang === 'string' ? (req.body as { lang: string }).lang : 'he',
      error: err.message,
      durationMs: Date.now() - started,
    });
    if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
  });
});

async function handle(req: Request, res: Response, started: number): Promise<void> {
  if (!smartAvailable()) {
    recordSearch({
      kind: 'smart',
      outcome: 'unavailable',
      query: typeof (req.body as { q?: unknown })?.q === 'string' ? (req.body as { q: string }).q : null,
      error: 'neither ANTHROPIC_API_KEY nor GEMINI_API_KEY is set',
      durationMs: Date.now() - started,
    });
    res.status(503).json({
      error: 'smart_search_unavailable',
      message: 'החיפוש החכם אינו מוגדר בשרת. יש להגדיר ANTHROPIC_API_KEY או GEMINI_API_KEY.',
    });
    return;
  }

  const parsed = RequestSchema.safeParse(req.body);
  if (!parsed.success) {
    recordSearch({
      kind: 'smart',
      outcome: 'invalid',
      query: typeof (req.body as { q?: unknown })?.q === 'string' ? (req.body as { q: string }).q : null,
      error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      durationMs: Date.now() - started,
    });
    res.status(400).json({ error: 'bad_request', message: 'q is required (2–500 characters)' });
    return;
  }

  const { q, lat, lon, lang, format } = parsed.data;

  const key = req.ip ?? 'unknown';
  if (overLimit(key)) {
    // Logged without the address that was throttled. Knowing that the ceiling
    // is being hit is an operational fact; knowing whose search it was is not
    // one this table is allowed to hold.
    recordSearch({
      kind: 'smart',
      outcome: 'rate_limited',
      query: q,
      lang,
      hasLocation: lat !== undefined,
      durationMs: Date.now() - started,
    });
    res.status(429).json({
      error: 'rate_limited',
      message: 'יותר מדי חיפושים חכמים בשעה האחרונה. אפשר להשתמש בחיפוש הרגיל.',
    });
    return;
  }

  const result = await runSmartSearch({ q, lat, lon, lang, format, started });

  if (result.declined) {
    res.status(422).json({
      error: 'declined',
      message: 'לא הצלחנו לעבד את הבקשה הזו. אפשר לנסות לנסח אחרת או להשתמש בחיפוש הרגיל.',
    });
    return;
  }

  res.json({
    answer: result.answer,
    understood: result.understood,
    cards: result.cards,
    tools_used: result.tools_used,
  });
}

export interface SmartSearchInput {
  q: string;
  lat?: number | undefined;
  lon?: number | undefined;
  lang: string;
  format: 'brief' | 'prose';
  started: number;
  /**
   * Whether to write the search log. Off for the benchmark: sixty queries run
   * three ways every time someone checks a change would bury what real people
   * searched for under what the team searched for.
   */
  record?: boolean;
}

export interface SmartSearchResult {
  declined: boolean;
  answer: string;
  understood: Interpretation;
  cards: unknown[];
  tools_used: string[];
}

/**
 * The search itself, without the request around it — what the route answers
 * with, and what the benchmark measures. No rate limit here: that belongs to
 * the public door, not to the search.
 */
export async function runSmartSearch(input: SmartSearchInput): Promise<SmartSearchResult> {
  const { q, lat, lon, lang, format, started } = input;
  const record = input.record ?? true;

  const userText =
    lat !== undefined && lon !== undefined
      ? `${q}

(The person's location is lat ${lat}, lon ${lon}. Pass it to the search.)`
      : q;

  const cardIds: string[] = [];
  const interpretation: Interpretation = { responses: [], situations: [] };
  const calls: string[] = [];

  // One way of running a tool for both providers, so what is collected from
  // the results cannot depend on which model asked.
  const callTool = async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    const tool = toolsByName.get(name);
    if (!tool) return { content: 'Unknown tool', isError: true };
    try {
      const out = await tool.handler(args);
      collect(out, name, args, cardIds, interpretation);
      return { content: out, isError: false };
    } catch (err) {
      return { content: (err as Error).message, isError: true };
    }
  };

  const system = systemFor(format);
  // A written answer carrying four or five addresses and phone numbers needs
  // more room than a three-sentence caption.
  const maxOutputTokens = format === 'prose' ? 8192 : 4096;
  const viaGemini = () =>
    geminiToolLoop({
      apiKey: config.geminiApiKey,
      system,
      userText,
      tools: sharedTools,
      maxTurns: 6,
      maxOutputTokens,
      callTool,
    });

  let loop: ToolLoopResult;
  if (config.anthropicApiKey && !anthropicRejected) {
    try {
      loop = await anthropicToolLoop({ system, userText, maxOutputTokens, callTool });
    } catch (err) {
      if (!isKeyRejected(err) || !config.geminiApiKey) throw err;
      // A rejected key stays rejected until someone sets a new one, and a new
      // one only arrives with a deploy, which restarts this process. So the
      // verdict is kept rather than paid for again on every search.
      anthropicRejected = true;
      console.warn('[warn] smart search: Anthropic rejected ANTHROPIC_API_KEY; answering with Gemini until the next deploy.');
      cardIds.length = 0;
      calls.length = 0;
      interpretation.responses = [];
      interpretation.situations = [];
      loop = await viaGemini();
    }
  } else {
    loop = await viaGemini();
  }
  const { answer } = loop;

  if (loop.declined) {
    if (record) {
      recordSearch({
        kind: 'smart',
        outcome: 'declined',
        query: q,
        lang,
        hasLocation: lat !== undefined,
        toolsUsed: [...new Set(calls)],
        durationMs: Date.now() - started,
      });
    }
    return { declined: true, answer: '', understood: interpretation, cards: [], tools_used: [...new Set(calls)] };
  }

  // Cards are re-read from the database by id rather than taken from the
  // model's output. Nothing reaches the page that is not a real record.
  const cards = await loadCards(cardIds.slice(0, 20), lang, lat, lon);

  // Recorded with the answer and the tool calls, not just the count. A smart
  // search that produced a confident paragraph over zero cards reads as a
  // success in every other measure, and it is the failure worth catching.
  if (record) {
    recordSearch({
      kind: 'smart',
      outcome: outcomeFor(cards.length),
      query: q,
      responseIds: interpretation.responses.map((r) => r.id),
      situationIds: interpretation.situations.map((s) => s.id),
      city: interpretation.city ?? null,
      hasLocation: lat !== undefined,
      lang,
      resultCount: cards.length,
      cardIds: cardIds,
      answer,
      toolsUsed: [...new Set(calls)],
      durationMs: Date.now() - started,
    });
  }

  return {
    declined: false,
    answer: answer.trim(),
    understood: interpretation,
    cards,
    tools_used: [...new Set(calls)],
  };
}

/** Set once Anthropic has rejected the configured key; cleared by the restart a new key needs. */
let anthropicRejected = false;

/** Whether smart search can answer at all: a working Anthropic key, or a Gemini one. */
export function smartAvailable(): boolean {
  return Boolean((config.anthropicApiKey && !anthropicRejected) || config.geminiApiKey);
}

function isKeyRejected(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  return status === 401 || status === 403;
}

async function anthropicToolLoop(input: {
  system: string;
  userText: string;
  maxOutputTokens: number;
  callTool: (name: string, args: Record<string, unknown>) => Promise<{ content: unknown; isError: boolean }>;
}): Promise<ToolLoopResult> {
  const client = new Anthropic({ apiKey: config.anthropicApiKey });
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: input.userText }];
  let answer = '';

  // A bounded loop rather than an open-ended agent: this is a routing task, and
  // a public endpoint should not be able to spend unboundedly on one question.
  for (let turn = 0; turn < 6; turn += 1) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: input.maxOutputTokens,
      // Low effort deliberately: the task is to pick categories and run a
      // search, and someone waiting on a search page feels every second.
      output_config: { effort: 'low' },
      system: input.system,
      tools: anthropicTools,
      messages,
    });

    if (response.stop_reason === 'refusal') return { declined: true, answer: '' };

    for (const block of response.content) {
      if (block.type === 'text') answer += block.text;
    }

    if (response.stop_reason !== 'tool_use') break;

    messages.push({ role: 'assistant', content: response.content });

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      const { content, isError } = await input.callTool(block.name, (block.input ?? {}) as Record<string, unknown>);
      results.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: typeof content === 'string' ? content : JSON.stringify(content),
        ...(isError ? { is_error: true } : {}),
      });
    }

    // All results in one user message: splitting them teaches the model to stop
    // making parallel calls.
    messages.push({ role: 'user', content: results });
  }

  return { declined: false, answer };
}

/**
 * Pulls the card ids and the categories out of whatever the tools returned, so
 * the page can show real cards and tell the person what was understood.
 */
export function collect(
  out: unknown,
  toolName: string,
  input: unknown,
  cardIds: string[],
  interpretation: Interpretation,
): void {
  const record = out as Record<string, unknown>;

  for (const list of [record['services'], record['nearby'], record['also_available_nationwide']]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = (item as { card_id?: string }).card_id;
      if (id && !cardIds.includes(id)) cardIds.push(id);
    }
  }

  // Which categories the search actually ran on — taken from the arguments the
  // model passed, not from its prose, so the chips cannot misreport it.
  if (toolName === 'search_services' && input && typeof input === 'object') {
    const args = input as { response_ids?: string[]; situation_ids?: string[]; city?: string };
    if (args.city) interpretation.city = args.city;
    for (const [ids, target] of [
      [args.response_ids, interpretation.responses],
      [args.situation_ids, interpretation.situations],
    ] as const) {
      for (const id of ids ?? []) {
        if (!target.some((t) => t.id === id)) target.push({ id, name: id });
      }
    }
  }
}

export async function loadCards(
  ids: string[],
  lang: string,
  lat?: number,
  lon?: number,
): Promise<unknown[]> {
  if (ids.length === 0) return [];
  const { rows } = await query(
    `SELECT c.card_id, c.service_id, c.branch_id, c.organization_id,
            c.service_name, c.service_description,
            c.organization_name, c.organization_short_name, c.organization_kind,
            c.branch_name, c.address, c.city,
            ${pgis()}ST_Y(c.geom::${pgis()}geometry) AS lat, ${pgis()}ST_X(c.geom::${pgis()}geometry) AS lon,
            c.national_service, c.location_accurate, c.phone_numbers,
            c.response_ids, c.situation_ids, c.score, c.updated_at,
            0 AS also_available_at, 0 AS other_organizations,
            CASE WHEN $2::float8 IS NOT NULL AND c.geom IS NOT NULL
                 THEN round(${pgis()}ST_Distance(c.geom, ${pgis()}ST_SetSRID(${pgis()}ST_MakePoint($2::float8, $3::float8), 4326)::${pgis()}geography))::int
            END AS distance_m
       FROM cards c
       JOIN unnest($1::text[]) WITH ORDINALITY AS o(id, ord) ON o.id = c.card_id
      ORDER BY o.ord`,
    [ids, lon ?? null, lat ?? null],
  );
  void lang;
  return rows;
}

/** Lets the front end hide the button rather than offer something that 503s. */
smartRouter.get('/smart-search/status', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300').json({ available: smartAvailable() });
});
