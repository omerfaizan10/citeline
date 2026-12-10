import "server-only";
import fs from "node:fs";
import path from "node:path";
import type { Chunk, Citation } from "./types";
import papers from "@/data/papers.json";

const EMBEDDINGS_PATH = path.join(process.cwd(), "data", "embeddings.json");

let cachedChunks: Chunk[] | null = null;

export class CorpusNotIngestedError extends Error {
  constructor() {
    super(
      "data/embeddings.json is missing. Run the ingestion script first: " +
        "cd scripts && pip install -r requirements.txt && python ingest.py",
    );
    this.name = "CorpusNotIngestedError";
  }
}

function loadChunks(): Chunk[] {
  if (cachedChunks) return cachedChunks;
  if (!fs.existsSync(EMBEDDINGS_PATH)) {
    throw new CorpusNotIngestedError();
  }
  const raw = fs.readFileSync(EMBEDDINGS_PATH, "utf-8");
  cachedChunks = JSON.parse(raw) as Chunk[];
  return cachedChunks;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export type ScoredChunk = Chunk & { score: number };

export function searchChunks(
  queryEmbedding: number[],
  topK = 6,
): ScoredChunk[] {
  const chunks = loadChunks();
  return chunks
    .map((chunk) => ({
      ...chunk,
      score: cosineSimilarity(queryEmbedding, chunk.embedding),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * If a handful of papers dominate the broad top-K (the query is clearly
 * "about" one specific paper rather than a broad cross-corpus question),
 * returns that paper's id. Otherwise null.
 */
export function findDominantPaper(
  chunks: ScoredChunk[],
  minCount: number,
): string | null {
  const counts = new Map<string, number>();
  for (const chunk of chunks) {
    counts.set(chunk.paperId, (counts.get(chunk.paperId) ?? 0) + 1);
  }
  let dominant: string | null = null;
  let dominantCount = 0;
  for (const [paperId, count] of counts) {
    if (count > dominantCount) {
      dominant = paperId;
      dominantCount = count;
    }
  }
  return dominantCount >= minCount ? dominant : null;
}

const DOMINANCE_MIN_COUNT = 3;
const FOCUSED_TOP_K = 14;

export type AdaptiveSearchResult = {
  matches: ScoredChunk[];
  // Set when one paper clearly dominates the broad results. The caller then
  // gives the model that paper's full text instead of scattered excerpts.
  focusPaperId: string | null;
};

/**
 * Broad search first (across the whole corpus). If one paper clearly
 * dominates those results, a question is almost certainly "about" that
 * paper specifically -- in which case a flat top-K spread across the whole
 * corpus badly under-serves it (with 131 similar papers, a paper's own
 * chunks compete against near-duplicates from adjacent papers for a handful
 * of slots). Re-run retrieval scoped to just that paper with a much larger
 * K instead. Those focused matches drive the citation cards; the answer
 * itself is generated from the full paper (see readPaper).
 */
export function adaptiveSearch(
  queryEmbedding: number[],
  broadTopK: number,
): AdaptiveSearchResult {
  const broad = searchChunks(queryEmbedding, broadTopK);
  const dominant = findDominantPaper(broad, DOMINANCE_MIN_COUNT);
  if (!dominant) return { matches: broad, focusPaperId: null };

  const focused = scorePaperChunks(dominant, queryEmbedding)
    .sort((a, b) => b.score - a.score)
    .slice(0, FOCUSED_TOP_K);

  // The "dominant" paper is a strong guess, not a certainty -- it can lock
  // onto a very close neighbor (RoBERTa instead of BERT, DDIM instead of
  // DDPM). Keep a couple of the next-best *other* papers from the broad
  // pass alongside the deep dive, so a slightly-wrong guess doesn't fully
  // crowd out the paper the question was actually about.
  const alternates = broad.filter((c) => c.paperId !== dominant).slice(0, 2);

  return {
    matches: [...focused, ...alternates].sort((a, b) => b.score - a.score),
    focusPaperId: dominant,
  };
}

/**
 * Retrieval when the user has pinned a paper ("Focus on this paper"). No
 * guessing which paper the question is about: rank only that paper's
 * chunks for the citation cards, and the caller reads it in full.
 */
export function pinnedSearch(
  paperId: string,
  queryEmbedding: number[],
): AdaptiveSearchResult {
  const matches = scorePaperChunks(paperId, queryEmbedding)
    .sort((a, b) => b.score - a.score)
    .slice(0, FOCUSED_TOP_K);
  return { matches, focusPaperId: matches.length ? paperId : null };
}

function scorePaperChunks(
  paperId: string,
  queryEmbedding: number[],
): ScoredChunk[] {
  return loadChunks()
    .filter((c) => c.paperId === paperId)
    .map((chunk) => ({
      ...chunk,
      score: cosineSimilarity(queryEmbedding, chunk.embedding),
    }));
}

// ~120 chunks of ~250 new tokens each is roughly 30k tokens. That covers
// every paper up to ~3x the corpus median in full; only the handful of very
// long ones (technical reports with big appendices) get trimmed.
export const MAX_READING_CHUNKS = 120;

/**
 * Picks which chunks of one paper the model reads, in reading order. A paper
 * that fits the budget is returned whole. A longer one keeps its most
 * query-relevant chunks plus its opening chunks (title, abstract, intro
 * framing), still in document order, so the model reads coherent stretches
 * of the paper rather than isolated snippets.
 */
export function selectForReading(
  chunks: ScoredChunk[],
  maxChunks: number,
): ScoredChunk[] {
  const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  if (ordered.length <= maxChunks) return ordered;

  const keep = new Set<number>();
  const openingCount = Math.min(4, maxChunks);
  for (const c of ordered.slice(0, openingCount)) keep.add(c.chunkIndex);
  for (const c of [...chunks].sort((a, b) => b.score - a.score)) {
    if (keep.size >= maxChunks) break;
    keep.add(c.chunkIndex);
  }
  return ordered.filter((c) => keep.has(c.chunkIndex));
}

/**
 * Joins consecutive chunks back into running text. Ingestion cut chunks
 * with a 50-token overlap, so the start of each chunk repeats the end of
 * the previous one; strip that repeat instead of feeding it twice. Chunks
 * that aren't adjacent (a long paper was trimmed) are separated by a
 * visible "[...]" so the model knows text was skipped.
 */
export function joinChunks(
  chunks: Pick<Chunk, "chunkIndex" | "text">[],
): string {
  let out = "";
  let prevIndex: number | null = null;
  for (const chunk of chunks) {
    if (prevIndex === null) {
      out = chunk.text;
    } else if (chunk.chunkIndex !== prevIndex + 1) {
      out += "\n\n[...]\n\n" + chunk.text;
    } else {
      out += stripOverlap(out, chunk.text);
    }
    prevIndex = chunk.chunkIndex;
  }
  return out;
}

function stripOverlap(previous: string, next: string): string {
  // Token-boundary decoding means the overlap isn't always byte-identical
  // at its very first characters, so probe with a few offsets into `next`.
  const tail = previous.slice(-600);
  for (const skip of [0, 1, 2, 4, 8]) {
    const probe = next.slice(skip, skip + 60);
    if (probe.length < 60) break;
    const at = tail.lastIndexOf(probe);
    if (at === -1) continue;
    const overlapLength = tail.length - at;
    if (next.slice(skip, skip + overlapLength) === tail.slice(at)) {
      return next.slice(skip + overlapLength);
    }
  }
  return "\n" + next;
}

/** The text of one paper for the model to read, in document order. */
export function readPaper(paperId: string, queryEmbedding: number[]): string {
  const selected = selectForReading(
    scorePaperChunks(paperId, queryEmbedding),
    MAX_READING_CHUNKS,
  );
  return joinChunks(selected);
}

export function toCitations(chunks: ScoredChunk[]): Citation[] {
  const byPaper = new Map<string, ScoredChunk>();
  for (const chunk of chunks) {
    const existing = byPaper.get(chunk.paperId);
    if (!existing || chunk.score > existing.score) {
      byPaper.set(chunk.paperId, chunk);
    }
  }
  return Array.from(byPaper.values())
    .sort((a, b) => b.score - a.score)
    .map((chunk) => {
      const paper = papers.find((p) => p.id === chunk.paperId);
      return {
        paperId: chunk.paperId,
        title: paper?.title ?? chunk.paperId,
        authors: paper?.authors ?? "",
        year: paper?.year ?? 0,
        snippet:
          chunk.text.slice(0, 220).trim() +
          (chunk.text.length > 220 ? "…" : ""),
        score: Math.round(chunk.score * 1000) / 1000,
      };
    });
}
