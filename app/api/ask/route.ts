import { NextRequest } from "next/server";
import {
  getOpenAIClient,
  CHAT_MODEL,
  EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
} from "@/lib/openai";
import {
  adaptiveSearch,
  pinnedSearch,
  readPaper,
  toCitations,
  CorpusNotIngestedError,
} from "@/lib/search";
import { checkRateLimit, getClientKey } from "@/lib/rateLimit";
import { recordEvent, type AskEvent } from "@/lib/stats";
import type { ChatMessage } from "@/lib/types";
import papers from "@/data/papers.json";

export const runtime = "nodejs";

const MAX_QUESTION_LENGTH = 800;
// gpt-4o-mini's context window (128k tokens) comfortably fits far more than
// this; the real constraint is conversational coherence, not tokens. 12
// turns (6 exchanges) covers a genuine back-and-forth without the prompt
// growing unboundedly on a long session.
const MAX_HISTORY_TURNS = 12;

// Structured, single-line JSON logs (greppable in Vercel's function log
// viewer) plus a best-effort write to Redis for the /stats page. The Redis
// write inside recordEvent silently no-ops if Upstash isn't configured, so
// this never depends on stats infrastructure existing.
async function logRequest(
  clientKey: string,
  entry: Omit<AskEvent, "timestamp">,
) {
  console.log(JSON.stringify({ event: "ask_request", clientKey, ...entry }));
  await recordEvent({ ...entry, timestamp: new Date().toISOString() });
}

const SYSTEM_PROMPT = `You are Citeline, a research assistant that answers questions strictly using the source text provided below (either the full text of one paper, short excerpts, or both), drawn from a fixed corpus of machine learning papers.

Rules:
- Answer only from the provided text. Do not use outside knowledge, even if you recognize the paper.
- If the provided text doesn't contain enough information to answer, say so plainly instead of guessing.
- Write like a knowledgeable colleague explaining a paper, not like a search engine: clear, precise, no filler, no bullet-point-only answers unless the question calls for a list.
- Do not invent citation markers like [1] in your prose. The sources are shown separately in the UI; just refer to papers by name when useful.
- Keep answers focused. A few tight paragraphs beats an exhaustive essay.
- Write in plain, natural prose. Do not use em dashes (—); use commas,
  periods, or parentheses instead.
- The UI renders plain text only, not LaTeX or Markdown. Never use LaTeX
  notation (no \\[, \\text{}, \\cdot, etc.) or Markdown formatting. Describe
  equations in plain words or simple inline notation instead, e.g. "the
  output is the softmax of QK^T divided by the square root of d_k, times V".`;

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const clientKey = getClientKey(req.headers);

  const rateLimit = checkRateLimit(clientKey);
  if (!rateLimit.allowed) {
    await logRequest(clientKey, { outcome: "rate_limited" });
    return Response.json(
      { error: "Too many requests. Please wait a bit before asking again." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      },
    );
  }

  let body: {
    question?: string;
    history?: ChatMessage[];
    focusPaperId?: string;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const question = (body.question ?? "").trim();
  if (!question) {
    return Response.json({ error: "Question is required." }, { status: 400 });
  }
  if (question.length > MAX_QUESTION_LENGTH) {
    return Response.json(
      { error: `Question must be under ${MAX_QUESTION_LENGTH} characters.` },
      { status: 400 },
    );
  }

  const history = (body.history ?? []).slice(-MAX_HISTORY_TURNS);

  try {
    const openai = getOpenAIClient();

    // Retrieval needs to see what the conversation is actually about, not
    // just the latest message in isolation -- a bare follow-up like "go
    // into more detail" carries almost no topical signal on its own and
    // would otherwise retrieve near-random chunks. Folding in the last
    // couple of turns grounds the embedding in the real topic.
    const retrievalQuery = [
      ...history.slice(-2).map((h) => h.content),
      question,
    ]
      .join("\n")
      .slice(0, 2000);

    const embeddingResponse = await openai.embeddings.create({
      model: EMBEDDING_MODEL,
      input: retrievalQuery,
      dimensions: EMBEDDING_DIMENSIONS,
    });
    const queryEmbedding = embeddingResponse.data[0].embedding;

    // A pinned paper (the "Focus" button) skips the dominance guess entirely.
    // Ignore ids that aren't in the corpus rather than erroring.
    const pinned = papers.find((p) => p.id === body.focusPaperId);
    const { matches, focusPaperId } = pinned
      ? pinnedSearch(pinned.id, queryEmbedding)
      : adaptiveSearch(queryEmbedding, 6);
    const citations = toCitations(matches).slice(0, 5);

    // When the question is about one paper, the model reads that paper's
    // full text (in document order) rather than a dozen isolated excerpts,
    // so it can follow the method, experiments, and caveats as written.
    // Excerpts from other papers ride along in case the focus guess was a
    // close neighbor of the paper actually meant.
    const excerpts = (focusPaperId
      ? matches.filter((c) => c.paperId !== focusPaperId)
      : matches
    )
      .map((chunk, i) => `[Excerpt ${i + 1}, ${chunk.paperId}]\n${chunk.text}`)
      .join("\n\n");
    const context = focusPaperId
      ? `[Full text, ${focusPaperId}]\n${readPaper(focusPaperId, queryEmbedding)}` +
        (excerpts ? `\n\n${excerpts}` : "")
      : excerpts;

    const messages: {
      role: "system" | "user" | "assistant";
      content: string;
    }[] = [
      { role: "system", content: SYSTEM_PROMPT },
      ...history.map((turn) => ({ role: turn.role, content: turn.content })),
      {
        role: "user",
        content: `Source text:\n\n${context}\n\nQuestion: ${question}`,
      },
    ];

    const completion = await openai.chat.completions.create({
      model: CHAT_MODEL,
      messages,
      stream: true,
      temperature: 0.2,
    });

    const encoder = new TextEncoder();
    let answerLength = 0;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of completion) {
            const delta = chunk.choices[0]?.delta?.content;
            if (delta) {
              // The system prompt asks the model to avoid em dashes, but
              // instruction-following on style isn't reliable enough to
              // trust alone -- replace any that slip through. Em dashes
              // almost always mark a parenthetical aside, which a comma
              // reads naturally in their place.
              const cleaned = delta.replace(/\s*—\s*/g, ", ");
              controller.enqueue(encoder.encode(cleaned));
              answerLength += cleaned.length;
            }
          }
        } catch (err) {
          await logRequest(clientKey, {
            outcome: "stream_error",
            latencyMs: Date.now() - startedAt,
          });
          controller.error(err);
          return;
        }
        controller.close();
        await logRequest(clientKey, {
          outcome: "ok",
          questionPreview: question.slice(0, 150),
          citedPapers: citations.map((c) => c.paperId),
          topScore: citations[0]?.score ?? null,
          answerLength,
          latencyMs: Date.now() - startedAt,
        });
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Citations": encodeURIComponent(JSON.stringify(citations)),
        // Which paper (if any) the model read in full, for the UI label.
        "X-Read-Paper": focusPaperId ?? "",
      },
    });
  } catch (err) {
    await logRequest(clientKey, {
      outcome: "error",
      latencyMs: Date.now() - startedAt,
    });
    if (err instanceof CorpusNotIngestedError) {
      return Response.json({ error: err.message }, { status: 503 });
    }
    console.error(err);
    const message = err instanceof Error ? err.message : "Unknown error.";
    return Response.json({ error: message }, { status: 500 });
  }
}
