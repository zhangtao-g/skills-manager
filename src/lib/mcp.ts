import { invoke } from "@tauri-apps/api/core";

export const mcpInputClass = "min-h-9 w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] text-primary focus:border-accent focus:outline-none";
export const mcpCodeClass = mcpInputClass + " resize-y font-mono leading-6";

export function mcpError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type McpFormat = "standard" | "claude" | "codex" | "vs_code" | "open_code" | "gemini" | "hermes" | "antigravity" | "copilot";
export type McpTransport = "stdio" | "http" | "sse";
export type McpServer = {
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  bearer_token_env_var?: string;
  env_http_headers?: Record<string, string>;
  codex_options?: Record<string, unknown>;
};
export type McpStatus = "managed" | "external" | "outdated" | "conflict" | "absent" | "disabled" | "missing" | "changed";
export interface McpEntry {
  name: string;
  description: string;
  tags: string[];
  presets: string[];
  transport: McpTransport;
}
export interface McpAgent {
  key: string;
  name: string;
  path: string | null;
  format: McpFormat | null;
  error: string | null;
  servers: { name: string; status: McpStatus; importable: boolean; owners: string[] | null }[];
}
export interface McpSnapshot {
  entries: McpEntry[];
  agents: McpAgent[];
  can_undo: boolean;
}
export interface McpDetail {
  server: McpServer;
  description: string;
  tags: string[];
}
export const emptyMcpDetail: McpDetail = { server: { transport: "stdio", command: "", args: [] }, description: "", tags: [] };
export interface McpImport {
  added: string[];
  skipped: string[];
  unsupported?: string[];
}
export type McpOutcome = "write" | "remove" | "unchanged" | "retained" | "external" | "adopt";
export interface McpPreview {
  operations: { agent: string; name: string; outcome: McpOutcome }[];
}
export type McpRequest =
  | { action: "snapshot" | "undo" }
  | { action: "detail" | "delete"; name: string }
  | { action: "render"; names: string[]; format: McpFormat }
  | { action: "save"; name: string; server: McpServer; description: string; tags: string[]; update: boolean }
  | { action: "import_text"; text: string; format: McpFormat }
  | { action: "import_agent"; agent: string; name: string }
  | { action: "import_clients"; agents: string[] }
  | { action: "release"; agent: string; name: string }
  | { action: "membership"; name: string; preset: string; include: boolean }
  | { action: "override"; agent: string; config: { path: string; format: McpFormat } | null }
  | { action: "export_backup"; password: string }
  | { action: "restore_backup"; password: string; text: string }
  | { action: "deploy"; agents: string[]; names: string[]; preset?: string; enable: boolean; preview?: boolean; adopt?: boolean };

export function mcpRequest<T>(request: McpRequest, projectId?: string): Promise<T> {
  return invoke("mcp_request", { request, projectId });
}

export interface RegistryServer {
  name: string;
  title?: string;
  description: string;
  version: string;
  repository?: { url?: string };
  remotes?: { type: string; url: string; variables?: object; headers?: { name: string; value?: string; isRequired?: boolean }[] }[];
  packages?: {
    registryType: string;
    identifier: string;
    version?: string;
    transport: { type: string };
    runtimeArguments?: unknown[];
    packageArguments?: unknown[];
    environmentVariables?: { name: string; value?: string; isRequired?: boolean }[];
  }[];
}

export interface RegistryResult {
  servers: { server: RegistryServer }[];
  metadata: { nextCursor?: string };
}

export function mcpRegistry(query: string, cursor?: string): Promise<RegistryResult> {
  return invoke("mcp_registry", { query, cursor });
}

export const mcpFormats: { value: McpFormat; label: string }[] = [
  { value: "standard", label: "JSON · mcpServers" },
  { value: "codex", label: "Codex · TOML" },
  { value: "claude", label: "Claude Code / CodeBuddy / WorkBuddy" },
  { value: "vs_code", label: "VS Code · JSON" },
  { value: "open_code", label: "OpenCode · JSON / JSONC" },
  { value: "gemini", label: "Gemini CLI · JSON" },
  { value: "hermes", label: "Hermes Agent · YAML" },
  { value: "antigravity", label: "Antigravity · JSON" },
  { value: "copilot", label: "GitHub Copilot CLI · JSON" },
];
