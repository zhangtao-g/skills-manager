import { invoke } from "@tauri-apps/api/core";

export const OPENCODE_GO_MODELS = [
  "deepseek-v4.1-flash",
  "deepseek-v4-pro",
  "glm-5.3-flash",
  "glm-5.3",
  "qwen3.8-flash",
  "qwen3.8-max",
  "kimi-k3",
  "gemini-4-argon",
] as const;

export const OPENVIKING_MCP_NAME = "openviking";
// OpenViking resolves the home alias to the current user's memory namespace.
export const MEMORY_ROOT = "viking://~/memories";

export function normalizeMemoryUri(uri: string) {
  return uri.trim().replace(/\/+$/, "")
    .replace(/^viking:\/\/user\/[^/]+(?=\/memories(?:\/|$))/, "viking://~");
}

export interface MemoryConfigSummary {
  vlm_provider: string;
  vlm_model: string;
  embedding_provider: string;
  embedding_api_base: string;
  embedding_model: string;
  embedding_dimension: number;
  workspace: string;
  host: string;
  port: number;
}

export type MemoryConfigUpdate = MemoryConfigSummary;

export interface MemorySnapshot {
  installed: boolean;
  running: boolean;
  healthy: boolean;
  version: string | null;
  runtime_dir: string;
  config_path: string;
  studio_url: string;
  mcp_url: string;
  opencode_auth_ready: boolean;
  config: MemoryConfigSummary;
  port: number;
  error: "invalidConfig" | "runtimeMissing" | "portInUse" | null;
  log_tail: string;
}

export interface MemoryTestResult {
  vlm_ok: boolean;
  vlm_ms: number | null;
  vlm_error: string | null;
  embedding_ok: boolean;
  embedding_ms: number | null;
  embedding_error: string | null;
}

export interface MemoryDirectoryEntry {
  uri: string;
  name: string;
  isDir: boolean;
  abstract?: string;
}

export interface MemorySearchHit {
  uri: string;
  score?: number;
  abstract?: string;
  level?: number;
}

export interface MemorySearchResult {
  memories: MemorySearchHit[];
  resources: MemorySearchHit[];
  skills: MemorySearchHit[];
}

export interface MemoryHistoryImportResult {
  discovered: Record<string, number>;
  planned_resources: number | null;
  planned_chunks: number | null;
  imported_resources: number;
  committed_chunks: number;
  skipped_noise: number;
  skipped_cached: number;
  failed_items: number;
}

export type MemoryRequest =
  | { action: "snapshot" | "start" | "stop" | "restart" | "test_models" }
  | { action: "save_config"; config: MemoryConfigUpdate }
  | { action: "import_history"; dry_run: boolean; limit?: number; no_commit?: boolean; sources?: string }
  | { action: "api"; method: "GET" | "POST"; path: string; body?: Record<string, unknown> };

export function memoryRequest<T>(request: MemoryRequest): Promise<T> {
  return invoke("memory_request", { request });
}

export function memoryApi<T>(path: string, body?: Record<string, unknown>) {
  return memoryRequest<{ result: T; has_more?: boolean }>({
    action: "api",
    method: body === undefined ? "GET" : "POST",
    path: `/api/v1${path}`,
    body,
  });
}
