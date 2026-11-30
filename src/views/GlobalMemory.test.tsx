// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_CHANGED_EVENT } from "../hooks/useMcp";
import type { McpSnapshot } from "../lib/mcp";
import { MEMORY_ROOT, type MemorySnapshot } from "../lib/memory";
import {
  buildMemoryGraph, computeRadialLayout, filterMemoryGraph, stepForceLayout, type GraphNodeKind,
} from "../lib/memoryGraph";
import { GlobalMemory } from "./GlobalMemory";

const { invoke, openUrl } = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("../i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({
  t: (key: string, values?: { source: string; count: number }) =>
    key.startsWith("memory.importHistoryDiscovered") ? values?.source + ": " + values?.count : key,
}) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const running: MemorySnapshot = {
  installed: true, running: true, healthy: true, version: "0.5.6",
  runtime_dir: "D:/software/openviking",
  config_path: "D:/software/openviking/ov.local.conf",
  studio_url: "http://127.0.0.1:1933/studio/",
  mcp_url: "http://127.0.0.1:1933/mcp",
  opencode_auth_ready: true,
  port: 1933,
  error: null,
  log_tail: "",
  config: {
    vlm_provider: "opencode-go", vlm_model: "deepseek-v4.1-flash", embedding_provider: "openai",
    embedding_api_base: "http://10.200.20.8:8001/v1", embedding_model: "youtu-embedding",
    embedding_dimension: 2048, workspace: "D:/software/openviking/data", host: "127.0.0.1", port: 1933,
  },
};
const clients: McpSnapshot = {
  entries: [], can_undo: false,
  agents: [
    { key: "codex", name: "Codex", path: "/codex", format: "codex", error: null, servers: [] },
    { key: "cursor", name: "Cursor", path: "/cursor", format: "standard", error: null, servers: [] },
    { key: "unavailable", name: "Unavailable", path: null, format: null, error: null, servers: [] },
  ],
};
const profileUri = MEMORY_ROOT + "/notes/profile.md";
const projectResource = "viking://resources/history/codex/skills-manager/session-1/transcript.md";
const trees = {
  [MEMORY_ROOT]: [
    { uri: "viking://user/local/memories/notes", name: "notes", isDir: true },
    { uri: "viking://user/local/memories/notes/profile.md", name: "profile.md", isDir: false },
    { uri: MEMORY_ROOT + "/graph_relations.json", name: "graph_relations.json", isDir: false },
  ],
  "viking://resources": [
    { uri: "viking://resources/history/codex/skills-manager", name: "skills-manager", isDir: true },
    { uri: projectResource, name: "transcript.md", isDir: false },
  ],
};
const relations = {
  entities: [
    { id: "entity:openviking", label: "OpenViking", kind: "entity" },
    { id: "project:skills-manager", label: "Skills Manager", kind: "project", uri: projectResource },
    { id: projectResource, uri: projectResource, kind: "resource", summary: "An imported transcript" },
  ],
  relations: [
    { source: profileUri, target: "entity:openviking", relation: "uses", weight: 2 },
    { source: "project:skills-manager", target: projectResource, relation: "contains_session", weight: 1 },
  ],
};

let snapshot: MemorySnapshot;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Layout physics is tested directly. Keep DOM assertions independent of the animation clock.
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  snapshot = running;
  openUrl.mockResolvedValue(undefined);
  invoke.mockImplementation(async (command, { request }) => {
    if (command === "mcp_request") {
      if (request.action === "snapshot") return clients;
      if (request.action === "deploy") return { operations: request.agents.map((agent: string) => ({ agent, outcome: "write" })) };
      return {};
    }
    if (request.action === "start") snapshot = running;
    if (request.action === "save_config") snapshot = { ...snapshot, config: request.config };
    if (request.action === "import_history") return {
      discovered: { codex: 2, claude: 3, workbuddy: 1 },
      imported_resources: request.dry_run ? 0 : 6, committed_chunks: request.dry_run ? 0 : 6,
      planned_resources: request.dry_run ? 6 : null, planned_chunks: request.dry_run ? 6 : null,
      skipped_noise: 0, skipped_cached: 0, failed_items: 0,
    };
    if (request.action === "api") {
      if (request.path.startsWith("/api/v1/fs/tree")) {
        const uri = new URLSearchParams(request.path.split("?")[1]).get("uri");
        if (uri === "viking://agent/skills") throw new Error("OpenViking API request failed (HTTP 404)");
        return { result: trees[uri as keyof typeof trees] ?? [] };
      }
      if (request.path.startsWith("/api/v1/fs/ls")) return { result: [{ uri: `${MEMORY_ROOT}/profile.md`, name: "profile.md", isDir: false }] };
      if (decodeURIComponent(request.path).endsWith("/graph_relations.json")) return { result: JSON.stringify(relations) };
      if (request.path.startsWith("/api/v1/content/read")) return { result: "## Sample note" };
    }
    return snapshot;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<GlobalMemory />));
async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

describe("memory graph builder and layouts", () => {
  const input = {
    trees, relationsJson: JSON.stringify(relations),
    markdownContents: {
      [profileUri]: "[[OpenViking]] [[Personal notes|Notes]]\n[Transcript](" + projectResource + ")",
      [profileUri + "/.abstract.md"]: "A short profile",
    },
  };
  it("merges canonical URIs, abstracts, projects and Markdown references, and collapses folder shells", () => {
    const full = buildMemoryGraph(input);
    expect(full.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: profileUri, kind: "memory", abstract: "A short profile", degree: 5 }),
      expect.objectContaining({ id: "project:skills-manager", kind: "project", uri: projectResource, label: "Skills Manager" }),
      expect.objectContaining({ id: projectResource, kind: "resource", summary: "An imported transcript" }),
      expect.objectContaining({ id: "entity:personal notes", kind: "entity" }),
    ]));
    expect(full.edges.filter(({ kind }) => kind === "project")).toHaveLength(1);
    expect(full.nodes.find(({ id }) => id === "viking://agent/skills")).toBeUndefined();
    expect(full.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: profileUri, target: "entity:openviking", kind: "relation", label: "uses", weight: 2 }),
      expect.objectContaining({ source: profileUri, target: "entity:openviking", kind: "topic" }),
      expect.objectContaining({ source: profileUri, target: projectResource, kind: "topic" }),
      expect.objectContaining({ source: "project:skills-manager", target: projectResource, kind: "project" }),
    ]));
    const collapsed = buildMemoryGraph({ ...input, hideFolders: true });
    expect(collapsed.nodes.some(({ kind }) => kind === "folder")).toBe(false);
    expect(collapsed.edges).toContainEqual(expect.objectContaining({ source: MEMORY_ROOT, target: profileUri, kind: "hierarchy" }));
    const kinds = new Set<GraphNodeKind>(["memory", "root", "entity", "project"]);
    const filtered = filterMemoryGraph(collapsed, "PROFILE", kinds);
    expect([...filtered.matches]).toEqual([profileUri]);
    expect(filtered.nodes.map(({ id }) => id)).toContain("entity:openviking");
    expect(filtered.nodes.map(({ id }) => id)).not.toContain(projectResource);
  });

  it("seeds repeatable radial positions and moves free nodes while preserving a drag pin", () => {
    const { nodes, edges } = buildMemoryGraph({ ...input, hideFolders: true });
    const radial = computeRadialLayout(nodes, edges, 960, 560);
    expect(computeRadialLayout(nodes, edges, 960, 560)).toEqual(radial);
    expect(new Set(radial.map(({ x, y }) => x + ":" + y)).size).toBe(nodes.length);
    expect(radial.filter(({ kind }) => kind === "root").every(({ x, y }) => Math.hypot(x - 480, y - 280) < 100)).toBe(true);
    const pinned = radial.map((node, index) => index ? node : { ...node, fx: 5, fy: 10 });
    let updated = pinned;
    for (let step = 0; step < 180; step++) updated = stepForceLayout(updated, edges, 960, 560, 0.975 ** step);
    expect(updated[0]).toMatchObject({ x: 5, y: 10, vx: 0, vy: 0 });
    expect(updated[1]).not.toEqual(radial[1]);
    expect(updated.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
  });
});

describe("Global Memory", () => {
  it("embeds the running Studio, reloads it, and opens the browser fallback", async () => {
    await render();
    const iframe = host.querySelector("iframe");
    expect(iframe?.src).toBe(running.studio_url);
    await click("memory.reloadStudio");
    expect(host.querySelector("iframe")).not.toBe(iframe);
    await click("memory.openStudio");
    expect(openUrl).toHaveBeenCalledWith(running.studio_url);
  });

  it("shows a start prompt when stopped and opens Studio after starting", async () => {
    snapshot = { ...running, running: false, healthy: false };
    await render();
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.textContent).toContain("memory.stoppedTitle");
    await click("memory.startService");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: { action: "start" } });
    expect(host.querySelector("iframe")?.src).toBe(running.studio_url);
  });

  it("saves the HTTP MCP server and deploys to configurable Agents with a refresh event", async () => {
    const changed = vi.fn();
    window.addEventListener(MCP_CHANGED_EVENT, changed, { once: true });
    await render();
    await click("memory.syncAll");
    expect(invoke).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ request: expect.objectContaining({
      action: "save", update: false, name: "openviking", server: { transport: "http", url: running.mcp_url },
    }) }));
    expect(invoke).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ request: {
      action: "deploy", agents: ["codex", "cursor"], names: ["openviking"], enable: true, adopt: true,
    } }));
    expect(changed).toHaveBeenCalledOnce();
  });

  it("offers OpenCode Go presets and submits the selected model", async () => {
    await render();
    await click("memory.config");
    const input = host.querySelector<HTMLInputElement>("input[list]")!;
    expect(input.value).toBe("deepseek-v4.1-flash");
    expect(host.querySelector('datalist option[value="kimi-k3"]')).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "kimi-k3");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("memory.saveConfig");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: {
      action: "save_config", config: { ...running.config, vlm_model: "kimi-k3" },
    } });
  });

  it("browses memory and renders the selected markdown", async () => {
    await render();
    await click("memory.explorer");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: expect.objectContaining({
      action: "api", method: "GET", path: expect.stringContaining(`uri=${encodeURIComponent(MEMORY_ROOT)}`),
    }) });
    await click("profile.md");
    expect(Array.from(host.querySelectorAll("h2")).some((heading) => heading.textContent === "Sample note")).toBe(true);
  });

  it("shows graph nodes, opens the Markdown inspector, follows a neighbor and opens the Explorer", async () => {
    await render();
    await click("memory.graph");
    await click("memory.graphLayout.radial");
    const profile = host.querySelector('[role="button"][aria-label="profile"]');
    expect(profile).not.toBeNull();
    await act(async () => profile!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(host.querySelector("aside h2")?.textContent).toBe("profile");
    expect(host.querySelector("aside article h2")?.textContent).toBe("Sample note");
    await click("OpenViking");
    expect(host.querySelector("aside h2")?.textContent).toBe("OpenViking");
    await click("profile");
    await click("memory.graphOpenExplorer");
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toBe("memory.explorer");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: expect.objectContaining({
      path: expect.stringContaining("/fs/ls?uri=" + encodeURIComponent(MEMORY_ROOT + "/notes")),
    }) });
  });

  it("requires confirmation after preview and reloads the graph after importing", async () => {
    await render();
    await click("memory.graph");
    const graphReads = () => invoke.mock.calls.filter(([, { request }]) => request.path?.includes("/fs/tree")).length;
    expect(graphReads()).toBe(3);
    await click("memory.importHistory");
    expect(host.textContent).toContain("Codex: 2");
    expect(host.textContent).toContain("Claude Code: 3");
    expect(host.textContent).toContain("WorkBuddy: 1");
    await click("common.cancel");
    expect(invoke.mock.calls.filter(([, { request }]) => request.action === "import_history").map(([, { request }]) => request))
      .toEqual([{ action: "import_history", dry_run: true }]);
    await click("memory.importHistory");
    await click("memory.importHistoryConfirm");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: { action: "import_history", dry_run: false, no_commit: false } });
    expect(graphReads()).toBe(6);
  });

  it("reloads the active Explorer listing after importing", async () => {
    await render();
    await click("memory.explorer");
    const explorerReads = () => invoke.mock.calls.filter(([, { request }]) => request.path?.includes("/fs/ls")).length;
    expect(explorerReads()).toBe(1);
    await click("memory.importHistory");
    await click("memory.importHistoryConfirm");
    expect(explorerReads()).toBe(2);
  });
});
