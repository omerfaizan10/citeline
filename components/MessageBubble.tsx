"use client";

import { useState } from "react";
import type { ChatMessage, Citation } from "@/lib/types";

export type PinnedPaper = { id: string; title: string };

function CitationChip({
  citation,
  isPinned,
  onTogglePin,
}: {
  citation: Citation;
  isPinned: boolean;
  onTogglePin?: (paper: PinnedPaper) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const matchPercent = Math.round(citation.score * 100);

  return (
    <div
      className={`rounded-xl border bg-surface ${isPinned ? "border-accent" : "border-border"}`}
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="group flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <span className="max-w-[200px] truncate text-[0.72rem] text-muted group-hover:text-accent">
            {citation.title}
          </span>
          <span className="text-[0.68rem] text-muted-2">{citation.year}</span>
          <span
            title="Cosine similarity between your question and this excerpt"
            className="ml-auto shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[0.62rem] font-medium text-accent"
          >
            {matchPercent}% match
          </span>
        </button>
        <a
          href={`https://arxiv.org/pdf/${citation.paperId}`}
          target="_blank"
          rel="noopener noreferrer"
          title="Open the original PDF on arXiv"
          className="shrink-0 px-1 py-0.5 text-[0.74rem] text-muted-2 hover:text-accent"
        >
          PDF ↗
        </a>
        {onTogglePin && (
          <button
            onClick={() =>
              onTogglePin({ id: citation.paperId, title: citation.title })
            }
            aria-pressed={isPinned}
            title={
              isPinned
                ? "Stop focusing on this paper"
                : "Answer follow-up questions from this paper's full text"
            }
            className={`shrink-0 rounded-full border px-2.5 py-1 text-[0.72rem] transition-colors ${
              isPinned
                ? "border-accent bg-accent text-accent-foreground"
                : "border-border text-muted hover:border-accent hover:text-accent"
            }`}
          >
            {isPinned ? "Focused" : "Focus"}
          </button>
        )}
      </div>

      {expanded && (
        <div className="border-t border-border px-3 py-2.5">
          <p className="text-[0.78rem] leading-relaxed text-muted">
            &ldquo;{citation.snippet}&rdquo;
          </p>
          <a
            href={`https://arxiv.org/abs/${citation.paperId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1.5 inline-block text-[0.72rem] text-accent hover:underline"
          >
            View on arXiv →
          </a>
        </div>
      )}
    </div>
  );
}

export default function MessageBubble({
  message,
  isStreaming,
  pinnedPaperId,
  onTogglePin,
}: {
  message: ChatMessage;
  isStreaming?: boolean;
  pinnedPaperId?: string | null;
  onTogglePin?: (paper: PinnedPaper) => void;
}) {
  const readPaper = message.readPaperId
    ? message.citations?.find((c) => c.paperId === message.readPaperId)
    : undefined;

  if (message.role === "user") {
    return (
      <div className="flex justify-end animate-fade-up">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-surface-raised border border-border px-4 py-2.5 text-[0.92rem] text-foreground">
          {message.content}
        </div>
      </div>
    );
  }

  return (
    <div className="animate-fade-up">
      <div className="mb-1.5 text-[0.68rem] uppercase tracking-[0.12em] text-muted-2">
        Answer
      </div>
      <div className="font-serif text-[1.02rem] leading-[1.7] text-foreground whitespace-pre-wrap">
        {message.content}
        {isStreaming && (
          <span className="animate-caret ml-0.5 inline-block h-[1.05em] w-[2px] translate-y-[2px] bg-accent" />
        )}
      </div>

      {message.readPaperId && (
        <p className="mt-4 flex items-center gap-1.5 text-[0.72rem] text-muted">
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[0.68rem] font-medium uppercase tracking-[0.08em] text-accent">
            Read full paper
          </span>
          <span className="truncate">
            {readPaper?.title ?? message.readPaperId}
          </span>
        </p>
      )}

      {message.citations && message.citations.length > 0 && (
        <div
          className={`${message.readPaperId ? "mt-2" : "mt-4"} flex flex-col gap-1.5`}
        >
          {message.citations.map((citation) => (
            <CitationChip
              key={citation.paperId}
              citation={citation}
              isPinned={pinnedPaperId === citation.paperId}
              onTogglePin={onTogglePin}
            />
          ))}
        </div>
      )}
    </div>
  );
}
