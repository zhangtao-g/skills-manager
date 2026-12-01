import { MEMORY_ROOT, memoryApi, normalizeMemoryUri } from "./memory";

export const AGENT_SOURCES_URI = MEMORY_ROOT + "/.agent_sources.json";

export const knownAgentLabels: ReadonlyMap<string, string> = new Map([
  ["codex", "Codex"],
  ["claude", "Claude Code"],
  ["workbuddy", "WorkBuddy"],
  ["codebuddy", "CodeBuddy"],
  ["antigravity", "Antigravity"],
  ["gemini", "Gemini"],
  ["opencode", "OpenCode"],
  ["cursor", "Cursor"],
  ["windsurf", "Windsurf"],
  ["openclaw", "OpenClaw"],
]);

export type AgentSources = {
  labels: Map<string, string>;
  items: Map<string, string[]>;
};

export function normalizeAgentSlug(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const slug = value.trim().toLowerCase();
  return slug === "claude-code" ? "claude" : slug || undefined;
}

export function agentLabel(slug: string, labels?: ReadonlyMap<string, string>) {
  const key = normalizeAgentSlug(slug) ?? slug;
  return labels?.get(key) ?? knownAgentLabels.get(key) ?? slug;
}

export function inferAgentFromUri(uri?: string): string | undefined {
  return normalizeAgentSlug(/^viking:\/\/resources\/(?:history|agent-memories)\/([^/]+)\//.exec(uri?.trim() ?? "")?.[1]);
}

export function parseAgentSlugs(value: unknown) {
  return Array.isArray(value) ? value.map(normalizeAgentSlug).filter((slug) => slug !== undefined) : [];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseAgentSources(raw: unknown): AgentSources {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = undefined;
    }
  }
  const { agents, items } = record(raw);
  const labels = new Map<string, string>();
  const byUri = new Map<string, string[]>();
  for (const [key, label] of Object.entries(record(agents))) {
    const slug = normalizeAgentSlug(key);
    if (slug && typeof label === "string" && label.trim()) labels.set(slug, label.trim());
  }
  for (const [key, value] of Object.entries(record(items))) {
    const uri = normalizeMemoryUri(key);
    const slugs = parseAgentSlugs(value);
    if (uri && slugs.length) byUri.set(uri, [...new Set([...(byUri.get(uri) ?? []), ...slugs])]);
  }
  return { labels, items: byUri };
}

export function agentsForUri(index: AgentSources, uri: string, isDir?: boolean) {
  const canonical = normalizeMemoryUri(uri);
  const indexed = index.items.get(canonical) ?? [];
  const inferred = inferAgentFromUri(isDir ? canonical + "/" : canonical);
  return inferred && !indexed.includes(inferred) ? [...indexed, inferred] : indexed;
}

export async function loadAgentSources(): Promise<AgentSources> {
  try {
    const { result } = await memoryApi<unknown>("/content/read?uri=" + encodeURIComponent(AGENT_SOURCES_URI));
    return parseAgentSources(result);
  } catch {
    return parseAgentSources(undefined);
  }
}
