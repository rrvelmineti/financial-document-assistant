export interface DocumentInfo {
  id: number;
  filename: string;
  size_bytes: number;
  pages: number;
  chunks: number;
  embedder: string;
  uploaded_at: string;
}

export interface Passage {
  chunk_id: number;
  document_id: number;
  filename: string;
  page: number;
  text: string;
  context: string;
  score: number;
}

export interface Citation {
  chunk_id: number;
  document_id: number;
  filename: string;
  page: number;
  quote: string;
  passage: string;
  context: string;
  /** Document title and its official public source opened at this page (null for uploaded files). */
  title?: string;
  source_url?: string | null;
}

export interface Verification {
  verifier_version: string | null;
  citations_checked: number;
  citations_verified: number;
  figures_checked: number;
  figures_verified: number;
}

export type Status = "answered" | "not_found" | "unverified" | "no_ai" | "error";

export interface AnswerResult {
  status: Status;
  answer: string | null;
  reason?: string | null;
  citations: Citation[];
  passages: Passage[];
  rejected_citations?: string[];
  model?: string | null;
  latency_ms: number;
  verification?: Verification;
}

export interface Health {
  ok: boolean;
  ai_enabled: boolean;
  documents: number;
  passages_indexed: number;
  questions_logged: number;
  embedder: string;
  database: string;
  /** The server's upload limit; older servers do not send it. */
  max_upload_mb?: number;
  max_pages?: number;
  top_k?: number;
}
