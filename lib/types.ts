export type Paper = {
  id: string; // arXiv id, e.g. "1706.03762"
  title: string;
  authors: string;
  year: number;
  topic: string;
};

export type Chunk = {
  paperId: string;
  chunkIndex: number;
  text: string;
  embedding: number[];
};

export type Citation = {
  paperId: string;
  title: string;
  authors: string;
  year: number;
  snippet: string;
  score: number;
};

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  // arXiv id of the paper the model read in full for this answer, if any.
  readPaperId?: string;
};

export type AskResponse = {
  answer: string;
  citations: Citation[];
};
