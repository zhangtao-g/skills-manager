// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Layout } from "../components/Layout";
import { MCP_CHANGED_EVENT } from "../hooks/useMcp";
import { AGENT_SOURCES_URI } from "../lib/agentSources";
import type { McpSnapshot } from "../lib/mcp";
import { MEMORY_ROOT, normalizeMemoryUri, type MemorySnapshot } from "../lib/memory";
import {
  buildMemoryGraph, computeRadialLayout, filterMemoryGraph, graphNodeRadius, loadMemoryGraph, stepForceLayout,
  type GraphNodeKind, type MemoryGraph,
} from "../lib/memoryGraph";
import { createMemoryGraphCanvas } from "../lib/memoryGraphCanvas";
import { GlobalMemory } from "./GlobalMemory";

const { invoke, openUrl } = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("../components/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../components/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("../context/AppContext", () => ({ useApp: () => ({ refreshAppData: vi.fn() }) }));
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
const sidecarRead = "/api/v1/content/read?uri=" + encodeURIComponent(AGENT_SOURCES_URI);
const provenance = {
  version: 1,
  agents: { codex: "Codex CLI" },
  items: { "viking://user/default/memories/notes/profile.md": ["codex"] },
};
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
const crystalRelations = {
  entities: [
    { id: "crystal:profile", uri: "viking://user/local/memories/notes/profile.md", kind: "crystal", label: "Profile crystal", level: 3, evidence_count: 16, summary: "A durable preference" },
    { id: "crystal:workflow", uri: MEMORY_ROOT + "/crystals/workflow.md", kind: "crystal", label: "Workflow crystal", cluster: "work", level: "2", evidence_count: "7" },
    { ...relations.entities[0], cluster: "personal" },
    relations.entities[1],
  ],
  relations: [
    { source: "crystal:profile", target: "entity:openviking", relation: "crystallizes" },
    { source: projectResource, target: "crystal:workflow", kind: "crystal" },
  ],
  clusters: [
    { id: "personal", label: "Personal", palette: " Rose ", count: "2", crystal_ids: ["crystal:profile"], summary: "Preferences" },
    { id: "work", label: "Workflow", palette: "ice" },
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
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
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
        return { result: trees[uri as keyof typeof trees] ?? [], has_more: false };
      }
      if (request.path.startsWith("/api/v1/fs/ls")) return { result: [{ uri: `${MEMORY_ROOT}/profile.md`, name: "profile.md", isDir: false }] };
      if (request.path === sidecarRead) throw new Error("OpenViking API request failed (HTTP 404)");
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
  vi.restoreAllMocks();
});

const render = () => act(async () => root.render(<GlobalMemory />));
async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function sourceSelect() {
  return [...host.querySelectorAll("label")]
    .find((label) => label.firstElementChild?.textContent === "memory.sourceAgentFilter")?.querySelector("select");
}

async function filterByAgent(slug: string) {
  const select = sourceSelect()!;
  await act(async () => {
    select.value = slug;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function mockGraphCanvas() {
  const addColorStop = vi.fn();
  const gradient = vi.fn(() => ({ addColorStop }));
  const drawImage = vi.fn<(layer: HTMLCanvasElement) => void>();
  const fillText = vi.fn<CanvasRenderingContext2D["fillText"]>();
  const ellipse = vi.fn<CanvasRenderingContext2D["ellipse"]>();
  const setLineDash = vi.fn<CanvasRenderingContext2D["setLineDash"]>();
  const stroke = vi.fn(function (this: CanvasRenderingContext2D) {
    return { color: this.strokeStyle, width: this.lineWidth };
  });
  const noop = () => undefined;
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
    drawImage, createRadialGradient: gradient, measureText: () => ({ width: 80 }), setTransform: noop, clearRect: noop,
    translate: noop, scale: noop, save: noop, restore: noop, fillRect: noop, beginPath: noop, arc: noop, closePath: noop,
    stroke, ellipse, setLineDash, fill: noop, moveTo: noop, lineTo: noop, strokeText: noop, fillText,
  } as unknown as CanvasRenderingContext2D);
  return { addColorStop, drawImage, ellipse, fillText, gradient, setLineDash, stroke };
}

function driveGraphFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  let time = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++next, callback); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  function paintFrame() {
    const [id, callback] = frames.entries().next().value!;
    frames.delete(id);
    callback(time += 16);
  }
  return { frames, paintFrame };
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

  it("merges agent metadata, URI attribution and recorded_by edges in either direction", () => {
    const graph = buildMemoryGraph({
      trees,
      hideFolders: true,
      agentSourcesJson: {
        ...provenance,
        items: { ...provenance.items, [profileUri + "/"]: ["cursor", "claude-code", 1], [projectResource]: ["openclaw"] },
      },
      relationsJson: {
        entities: [
          { id: "agent:codex", kind: "agent", label: "Codex" },
          { id: "workbuddy", kind: "agent", label: "WorkBuddy Hub" },
          { ...crystalRelations.entities[0], source_agents: ["codex", "claude"], sourceAgents: ["gemini"] },
        ],
        relations: [
          { source: "agent:codex", target: "crystal:profile", relation: "recorded_by" },
          { source: profileUri, target: "workbuddy", relation: "recorded_by" },
          { source: "agent:windsurf", target: projectResource, relation: "recorded_by" },
        ],
      },
    });
    expect(graph.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "agent:codex", kind: "agent" }),
      expect.objectContaining({ id: "agent:windsurf", kind: "agent" }),
      expect.objectContaining({ id: profileUri, kind: "crystal", sourceAgents: ["codex", "claude", "gemini", "cursor", "workbuddy"] }),
      expect.objectContaining({ id: projectResource, sourceAgents: ["openclaw", "codex", "windsurf"] }),
    ]));
    expect(graph.agentLabels).toMatchObject({ codex: "Codex CLI", claude: "Claude Code", workbuddy: "WorkBuddy Hub" });
    const kinds = new Set<GraphNodeKind>(["crystal", "agent", "resource"]);
    expect([...filterMemoryGraph(graph, "WorkBuddy Hub", kinds).matches]).toContain(profileUri);
    expect([...filterMemoryGraph(graph, "claude-code", kinds).matches]).toContain(profileUri);
    expect(filterMemoryGraph(graph, "", kinds, "claude-code").nodes.map(({ id }) => id)).toEqual([profileUri]);
    expect(filterMemoryGraph(graph, "", kinds, "windsurf").edges).toContainEqual(expect.objectContaining({
      source: "agent:windsurf", target: projectResource, label: "recorded_by",
    }));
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

  it("preserves crystal metadata, merges tree aliases and seeds clusters with supporting particles", () => {
    const { nodes, edges, clusters } = buildMemoryGraph({ trees, relationsJson: crystalRelations });
    expect(nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: profileUri, label: "Profile crystal", kind: "crystal", cluster: "personal", level: 3, evidenceCount: 16, summary: "A durable preference" }),
      expect.objectContaining({ id: "crystal:workflow", kind: "crystal", cluster: "work", level: 2, evidenceCount: 7 }),
      expect.objectContaining({ id: projectResource, kind: "resource", cluster: "work" }),
    ]));
    expect(nodes.find(({ id }) => id === "crystal:profile")).toBeUndefined();
    expect(edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: profileUri, target: "entity:openviking", kind: "crystal", label: "crystallizes" }),
      expect.objectContaining({ source: projectResource, target: "crystal:workflow", kind: "crystal" }),
    ]));
    expect(clusters).toEqual(expect.arrayContaining([
      { id: "personal", label: "Personal", palette: "rose", count: 2, crystalIds: [profileUri], summary: "Preferences" },
      expect.objectContaining({ id: "work", count: 2, crystalIds: ["crystal:workflow"] }),
    ]));
    const radius = (kind: GraphNodeKind) => graphNodeRadius({ id: kind, label: kind, kind, degree: 4 });
    expect(radius("crystal")).toBeCloseTo(13.8);
    expect(radius("project")).toBeCloseTo(8.8);
    expect(radius("entity")).toBeCloseTo(6.1);
    expect(radius("memory")).toBeCloseTo(3.5);
    expect(graphNodeRadius(nodes.find(({ id }) => id === profileUri)!)).toBe(18);

    const radial = computeRadialLayout(nodes, edges, 960, 560);
    expect(computeRadialLayout(nodes, edges, 960, 560)).toEqual(radial);
    expect(new Set(radial.map(({ x, y }) => x + ":" + y)).size).toBe(nodes.length);
    const [personal, work, supporting] = [profileUri, "crystal:workflow", projectResource].map((id) => radial.find((node) => node.id === id)!);
    expect(Math.hypot(work.x - personal.x, work.y - personal.y)).toBeGreaterThan(100);
    expect(Math.hypot(work.x - supporting.x, work.y - supporting.y)).toBeLessThan(100);
    expect(computeRadialLayout([personal], [], 960, 560)[0]).toMatchObject({ x: 480, y: 280 });
  });

  it("spreads a crowded crystal fan across rings while keeping its nearest leaves close", () => {
    const leaves = Array.from({ length: 16 }, (_, index): MemoryGraph["nodes"][number] => ({
      id: "leaf-" + String(index).padStart(2, "0"), label: "Leaf " + index, kind: "memory", degree: 1, cluster: "work",
    }));
    const nodes: MemoryGraph["nodes"] = [
      { id: "root-a", label: "Root A", kind: "root", degree: 0 },
      { id: "root-b", label: "Root B", kind: "root", degree: 0 },
      { id: "other", label: "Other crystal", kind: "crystal", degree: 0, cluster: "personal" },
      { id: "work", label: "Work crystal", kind: "crystal", degree: leaves.length, cluster: "work" },
      ...leaves,
    ];
    const edges = leaves.map(({ id }): MemoryGraph["edges"][number] => ({
      id, source: id, target: "work", kind: "crystal", weight: 1,
    }));
    const layout = computeRadialLayout(nodes, edges, 0, 0);
    const [rootA, rootB, other, work, ...fan] = layout;
    const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    expect(computeRadialLayout(nodes, edges, 0, 0)).toEqual(layout);
    expect(Math.hypot(rootA.x, rootA.y)).toBeCloseTo(84);
    expect(distance(rootA, rootB)).toBeCloseTo(168);
    expect(distance(work, other)).toBeGreaterThan(500);
    expect(distance(work, fan[0])).toBeCloseTo(74);
    expect(distance(work, fan[7])).toBeCloseTo(130);
    expect(distance(fan[0], fan[1])).toBeGreaterThan(44);
  });

  it("requests both indexes and paginated trees, advancing by the actual page size", async () => {
    invoke.mockImplementation(async (_, { request: { path } }) => {
      const url = new URL(path, "http://localhost");
      if (path === sidecarRead) throw new Error("OpenViking API request failed (HTTP 404)");
      if (url.pathname.endsWith("/content/read")) return { result: crystalRelations };
      const uri = url.searchParams.get("uri");
      if (uri !== MEMORY_ROOT) return { result: [], has_more: false };
      return url.searchParams.get("offset") === "0"
        ? { result: trees[MEMORY_ROOT].slice(0, 2), has_more: true }
        : { result: trees[MEMORY_ROOT].slice(2), has_more: false };
    });
    const data = await loadMemoryGraph();
    expect(data).toMatchObject({ trees: { [MEMORY_ROOT]: trees[MEMORY_ROOT] }, relationsJson: crystalRelations, markdownContents: {}, limited: false });
    expect(data.agentSources.items.size).toBe(0);
    const paths = invoke.mock.calls.map(([, { request }]) => request.path as string);
    expect(paths).toHaveLength(6);
    const memoryPages = paths.filter((path) => path.startsWith("/api/v1/fs/tree?uri=" + encodeURIComponent(MEMORY_ROOT)));
    expect(memoryPages.map((path) => path.split("&").slice(1).join("&"))).toEqual([
      "level_limit=16&limit=400&offset=0", "level_limit=16&limit=400&offset=2",
    ]);
    expect(paths.filter((path) => path.includes("/content/"))).toEqual([
      "/api/v1/content/read?uri=" + encodeURIComponent(MEMORY_ROOT + "/graph_relations.json"),
      sidecarRead,
    ]);
  });

  it("caps a root at 2,400 entries when the service has more pages", async () => {
    const page = Array.from({ length: 400 }, () => trees[MEMORY_ROOT][1]);
    invoke.mockImplementation(async (_, { request: { path } }) => path.startsWith("/api/v1/fs/tree?uri=" + encodeURIComponent(MEMORY_ROOT))
      ? { result: page, has_more: true } : { result: [] });
    const data = await loadMemoryGraph();
    expect(data.trees[MEMORY_ROOT]).toHaveLength(2400);
    expect(data.limited).toBe(true);
    expect(invoke.mock.calls.filter(([, { request }]) => request.path.includes("/fs/tree"))).toHaveLength(8);
  });

  it("caps Canvas pixel density, reuses gradients and stops scheduling frames after settling", () => {
    const { drawImage, gradient, setLineDash, stroke } = mockGraphCanvas();
    const { frames, paintFrame } = driveGraphFrames();
    vi.stubGlobal("devicePixelRatio", 3);
    const canvas = document.createElement("canvas");
    Object.defineProperties(canvas, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    const graph = buildMemoryGraph({ trees, relationsJson: crystalRelations });
    const scene = createMemoryGraphCanvas(canvas, graph, true, vi.fn());
    const filtered = { nodes: graph.nodes, edges: graph.edges, matches: new Set<string>() };
    scene.setScene(filtered, new Set(), new Map(), new Map());
    for (let tick = 0; tick < 200 && frames.size; tick++) paintFrame();
    expect(frames.size).toBe(0);
    expect([canvas.width, canvas.height]).toEqual([1600, 1200]);
    const buffers = new Set(drawImage.mock.calls.map(([image]) => image));
    const layers = [...buffers].filter(({ width, height }) => width > 48 || height > 48);
    expect(layers).toHaveLength(1);
    expect(layers[0].width).toBeLessThanOrEqual(canvas.width);
    expect(layers[0].height).toBeLessThanOrEqual(canvas.height);
    expect(buffers.size).toBeLessThanOrEqual(8);
    const renderedGradients = gradient.mock.calls.length;
    scene.pan(10, 10);
    scene.zoom(1.25, { x: 30, y: 12 });
    scene.setScene(filtered, new Set([profileUri]), new Map(), new Map());
    expect(frames.size).toBe(1);
    setLineDash.mockClear();
    stroke.mockClear();
    paintFrame();
    expect(gradient).toHaveBeenCalledTimes(renderedGradients);
    expect(setLineDash).toHaveBeenCalledWith([5, 4]);
    expect(stroke).toHaveReturnedWith({ color: "rgba(216, 142, 125, 0.68)", width: 1.1 });
    expect(stroke).toHaveReturnedWith({ color: "rgba(216, 142, 125, 0.16)", width: 1.1 });
    expect(frames.size).toBe(0);
    scene.dispose();
  });

  it("refits on resize until the user moves the camera and resumes after Fit", () => {
    const canvas = document.createElement("canvas");
    let width = 420, height = 360;
    Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
    const graph = buildMemoryGraph({ trees, relationsJson: crystalRelations });
    const reportZoom = vi.fn();
    const scene = createMemoryGraphCanvas(canvas, graph, false, reportZoom);
    scene.setScene({ nodes: graph.nodes, edges: graph.edges, matches: new Set() }, new Set(), new Map(), new Map());
    const compact = scene.camera;
    width = 1240;
    height = 900;
    scene.resize();
    const wide = scene.camera;
    expect(wide.scale).toBeGreaterThan(compact.scale);
    expect(wide.scale).toBeLessThanOrEqual(1.05);
    expect(reportZoom).toHaveBeenLastCalledWith(Math.round(wide.scale * 100));

    scene.pan(24, -20);
    scene.zoom(1.25);
    const manual = scene.camera;
    width = 420;
    height = 360;
    scene.resize();
    expect(scene.camera).toEqual(manual);
    scene.fit();
    expect(scene.camera).toEqual(compact);
    width = 1240;
    height = 900;
    scene.resize();
    expect(scene.camera).toEqual(wide);
    scene.dispose();
  });

  it("keeps focused and matched labels ahead of crystals and reveals other labels when zoomed in", () => {
    const { fillText } = mockGraphCanvas();
    const { paintFrame } = driveGraphFrames();
    const graph: MemoryGraph = {
      nodes: [
        { id: "higher", label: "Higher", kind: "crystal", degree: 1, level: 3 },
        { id: "lower", label: "Lower", kind: "crystal", degree: 1, level: 1 },
        { id: "match", label: "Match", kind: "memory", degree: 2 },
      ],
      edges: ["higher", "lower"].map((target) => ({
        id: target, source: "match", target, kind: "crystal", weight: 1,
      })),
      clusters: [],
    };
    const canvas = document.createElement("canvas");
    const scene = createMemoryGraphCanvas(canvas, graph, false, vi.fn());
    const kinds = new Set<GraphNodeKind>(["crystal", "memory"]);
    const all = filterMemoryGraph(graph, "", kinds);
    scene.setScene(all, new Set(), new Map(), new Map());
    const [, lower, match] = computeRadialLayout(graph.nodes, graph.edges, 0, 0).map((point) => scene.hit(point)!);
    scene.drag(lower, 48, 0);
    scene.drag(match, -48, 0);
    scene.finishDrag();
    scene.zoom(0.5);
    const labels = () => {
      fillText.mockClear();
      paintFrame();
      return fillText.mock.calls.map(([label]) => label);
    };
    expect(labels()).toEqual(["Higher"]);
    const filtered = filterMemoryGraph(graph, "Match", kinds);
    scene.setScene(filtered, new Set(), new Map(), new Map());
    expect(labels()).toEqual(["Match"]);
    scene.setScene(filtered, new Set(["lower"]), new Map(), new Map());
    expect(labels()).toEqual(["Lower"]);
    scene.zoom(4);
    expect(labels()).toEqual(["Lower", "Match", "Higher"]);
    scene.dispose();
  });

  it("bounds crystal territories to nearby evidence and paints them without cluster mists", () => {
    const { addColorStop, ellipse } = mockGraphCanvas();
    const { paintFrame } = driveGraphFrames();
    const graph: MemoryGraph = {
      nodes: [
        { id: "crystal", label: "Crystal", kind: "crystal", degree: 2, cluster: "core" },
        { id: "near", label: "Nearby evidence", kind: "memory", degree: 1, cluster: "core" },
        { id: "far", label: "Distant evidence", kind: "memory", degree: 1, cluster: "distant" },
      ],
      edges: [
        { id: "near-edge", source: "near", target: "crystal", kind: "crystal", weight: 1 },
        { id: "far-edge", source: "crystal", target: "far", kind: "crystal", weight: 1 },
      ],
      clusters: [],
    };
    const canvas = document.createElement("canvas");
    const scene = createMemoryGraphCanvas(canvas, graph, false, vi.fn());
    const kinds = new Set<GraphNodeKind>(["crystal", "memory"]);
    scene.setScene(filterMemoryGraph(graph, "", kinds), new Set(), new Map(), new Map());
    paintFrame();
    expect(addColorStop).toHaveBeenCalledWith(0, "rgba(216, 142, 125, 0.17)");
    expect(ellipse).toHaveBeenCalledOnce();
    const [x, y, rx, ry] = ellipse.mock.calls[0];
    const [crystal, near, far] = computeRadialLayout(graph.nodes, graph.edges, 0, 0);
    const ellipseDistance = (point: { x: number; y: number }) => Math.hypot((480 + point.x - x) / rx, (280 + point.y - y) / ry);
    expect(ellipseDistance(crystal)).toBeLessThan(1);
    expect(ellipseDistance(near)).toBeLessThan(1);
    expect(ellipseDistance(far)).toBeGreaterThan(1);
    expect(x).toBeCloseTo(480 + (crystal.x + near.x) / 2);
    expect(y).toBeCloseTo(280 + (crystal.y + near.y) / 2);
    expect(Math.max(rx, ry)).toBeLessThanOrEqual(190);

    scene.setScene(filterMemoryGraph(graph, "", new Set(["crystal"])), new Set(), new Map(), new Map());
    paintFrame();
    expect(ellipse).toHaveBeenLastCalledWith(480 + crystal.x, 280 + crystal.y, 74, 74, 0, 0, 2 * Math.PI);
    scene.dispose();
  });
});

describe("Global Memory", () => {
  it("renders fluid Studio, Explorer and graph panels inside the right pane", async () => {
    await act(async () => root.render(<MemoryRouter>
      <Routes><Route element={<Layout />}><Route index element={<GlobalMemory />} /></Route></Routes>
    </MemoryRouter>));
    const page = host.querySelector(".app-page")!;
    const rightPane = page.parentElement!.parentElement!.parentElement!;
    const iframe = page.querySelector("iframe")!;
    expect(rightPane.classList.contains("min-w-0")).toBe(true);
    expect(page.classList.contains("flex-1")).toBe(true);
    expect(iframe.classList.contains("flex-1")).toBe(true);
    expect(iframe.parentElement!.classList.contains("flex-1")).toBe(true);
    const studio = host.innerHTML;

    await click("memory.explorer");
    expect(page.querySelector("ul")!.classList.contains("overflow-y-auto")).toBe(true);
    expect(page.querySelector("ul")!.classList.contains("lg:max-h-none")).toBe(true);
    await click("memory.graph");
    const canvas = page.querySelector("canvas")!;
    const ledger = page.querySelector("aside")!;
    expect(canvas.parentElement!.classList.contains("flex-1")).toBe(true);
    expect(ledger.classList.contains("lg:w-80")).toBe(true);
    expect(ledger.querySelector("ul")!.classList.contains("min-h-0")).toBe(true);
    for (const fixedClass of [
      "min-w-[600px]", "max-w-[1200px]", "min-h-[640px]", "min-h-[560px]",
      "h-[calc(100vh-270px)]", "h-[calc(100vh-220px)]",
    ]) expect(studio + host.innerHTML).not.toContain(fixedClass);
  });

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
    expect(sourceSelect()).toBeUndefined();
    expect(host.querySelector("section header")?.textContent).toContain("memory.sourceUnknown");
  });

  it("shows and filters Explorer provenance across directory pages and search results", async () => {
    const claudeUri = "viking://resources/agent-memories/claude-code/project/memory.md";
    const peerUri = MEMORY_ROOT + "/peer.md";
    const sharedUri = MEMORY_ROOT + "/shared";
    const entries = [
      { uri: profileUri, name: "profile.md", isDir: false },
      { uri: peerUri, name: "peer.md", isDir: false },
      { uri: sharedUri, name: "shared", isDir: true },
    ];
    const index = {
      ...provenance,
      items: {
        ...provenance.items,
        [peerUri]: ["claude"],
        [sharedUri]: ["claude"],
        [sharedUri + "/codex-note.md"]: ["codex"],
      },
    };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const path = args.request.path ?? "";
      if (path === sidecarRead) return { result: JSON.stringify(index) };
      if (path.includes("/fs/ls")) return path.endsWith("offset=0")
        ? { result: entries, has_more: true }
        : { result: [{ uri: MEMORY_ROOT + "/other.md", name: "other.md", isDir: false }], has_more: false };
      if (path.endsWith("/search/find")) return { result: { memories: [{ uri: profileUri }], resources: [{ uri: claudeUri }], skills: [] } };
      return original(command, args);
    });
    const explorerReads = () => invoke.mock.calls.filter(([, { request }]) => request.path?.includes("/fs/ls")).length;
    const rows = () => [...host.querySelectorAll("ul > li")].map((row) => row.textContent);
    await render();
    await click("memory.explorer");
    expect(rows()).toEqual(["profile.mdCodex CLI", "peer.mdClaude Code", "sharedClaude Code"]);
    expect([...sourceSelect()!.options].map(({ text }) => text)).toEqual(["memory.allAgentSources", "Claude Code", "Codex CLI"]);
    await filterByAgent("codex");
    expect(rows()).toEqual(["profile.mdCodex CLI", "sharedClaude Code"]);
    await act(async () => host.querySelector("ul button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(host.querySelector("section header")?.textContent).toContain("memory.sourceAgent:Codex CLI");
    expect(explorerReads()).toBe(1);

    await click("memory.next");
    expect(rows()).toEqual([]);
    expect(host.textContent).toContain("memory.empty");
    expect(sourceSelect()?.value).toBe("codex");
    expect(explorerReads()).toBe(2);
    await click("memory.previous");
    expect(rows()).toEqual(["profile.mdCodex CLI", "sharedClaude Code"]);
    expect(explorerReads()).toBe(3);

    const query = sourceSelect()!.form!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(query, "memory");
      query.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("memory.find");
    expect(rows()).toEqual([profileUri + "Codex CLI"]);
    await filterByAgent("claude");
    expect(rows()).toEqual([claudeUri + "Claude Code"]);
    expect(explorerReads()).toBe(3);
  });

  it("shows graph nodes, opens the Markdown inspector, follows a neighbor and opens the Explorer", async () => {
    await render();
    await click("memory.graph");
    await click("memory.graphLayout.radial");
    const profileReads = () => invoke.mock.calls.filter(([, { request }]) => request.path?.startsWith("/api/v1/content/read?") &&
      normalizeMemoryUri(new URLSearchParams(request.path.split("?")[1]).get("uri") ?? "") === profileUri).length;
    expect(profileReads()).toBe(0);
    expect(host.querySelector('canvas[aria-label="memory.graphCanvas"]')).not.toBeNull();
    const profile = host.querySelector('aside button[aria-label="profile"]');
    expect(profile).not.toBeNull();
    await act(async () => profile!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(host.querySelector("aside h2")?.textContent).toBe("profile");
    expect(host.querySelector("aside article h2")?.textContent).toBe("Sample note");
    expect(profileReads()).toBe(1);
    await click("OpenViking");
    expect(host.querySelector("aside h2")?.textContent).toBe("OpenViking");
    await click("profile");
    expect(host.querySelector("aside article h2")?.textContent).toBe("Sample note");
    expect(profileReads()).toBe(1);
    await click("memory.graphOpenExplorer");
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toBe("memory.explorer");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: expect.objectContaining({
      path: expect.stringContaining("/fs/ls?uri=" + encodeURIComponent(MEMORY_ROOT + "/notes")),
    }) });
  });

  it("shows Agent hubs and provenance in the ledger, inspector and popover with bounded Canvas buffers", async () => {
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      const path = args.request.path ?? "";
      if (path === sidecarRead) return { result: provenance };
      if (decodeURIComponent(path).endsWith("/graph_relations.json")) return { result: {
        ...crystalRelations,
        entities: [...crystalRelations.entities, { id: "agent:codex", kind: "agent", label: "Codex" }],
        relations: [...crystalRelations.relations, { source: "agent:codex", target: profileUri, relation: "recorded_by" }],
      } };
      return original(command, args);
    });
    const { drawImage } = mockGraphCanvas();
    const { paintFrame } = driveGraphFrames();
    vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(960);
    vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(560);
    await render();
    await click("memory.graph");
    await act(async () => paintFrame());
    const buffers = new Set(drawImage.mock.calls.map(([image]) => image));
    expect(buffers.size).toBeGreaterThan(0);
    expect(buffers.size).toBeLessThanOrEqual(8);

    expect(sourceSelect()?.querySelector('option[value="codex"]')?.textContent).toBe("Codex CLI");
    await click("memory.graphFilter.agent");
    const ledger = host.querySelector("aside ul")!;
    expect(ledger.querySelector('button[aria-label="Codex"]')).not.toBeNull();
    expect(ledger.querySelector('button[aria-label="Profile crystal"]')).toBeNull();
    await click("memory.graphFilter.all");
    await filterByAgent("codex");
    const profile = ledger.querySelector<HTMLButtonElement>('button[aria-label="Profile crystal"]')!;
    expect(profile.querySelector('[title="memory.sourceAgent: Codex CLI"]')).not.toBeNull();
    expect(ledger.querySelector('button[aria-label="Workflow crystal"]')).toBeNull();
    await act(async () => profile.click());
    expect(host.querySelector('section[aria-label="memory.graphInspector"] header')?.textContent).toContain("memory.sourceAgent:Codex CLI");
    expect(host.querySelector("canvas")?.parentElement?.textContent).toContain("memory.sourceAgent:Codex CLI");
    await act(async () => paintFrame());
    expect(new Set(drawImage.mock.calls.map(([image]) => image))).toEqual(buffers);
    expect(invoke.mock.calls.filter(([, { request }]) => request.path?.includes("/fs/tree"))).toHaveLength(3);
  });

  it("shows the crystal territory legend and toggles both Canvas highlights without adding buffers", async () => {
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => decodeURIComponent(args.request.path ?? "").endsWith("/graph_relations.json")
      ? { result: crystalRelations } : original(command, args));
    const { addColorStop, drawImage, ellipse, setLineDash, stroke } = mockGraphCanvas();
    const { paintFrame } = driveGraphFrames();
    vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(960);
    vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(560);
    const createElement = vi.spyOn(document, "createElement");
    const canvasAllocations = () => createElement.mock.calls.filter(([tag]) => tag === "canvas").length;
    await render();
    await click("memory.graph");
    const toggle = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "memory.graphCrystalMask");
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => paintFrame());
    expect(ellipse).toHaveBeenCalledTimes(2);
    expect(setLineDash).toHaveBeenCalledWith([5, 4]);
    expect(stroke).toHaveReturnedWith({ color: "rgba(216, 142, 125, 0.42)", width: 1.1 });
    expect(addColorStop).toHaveBeenCalledWith(0, "rgba(216, 142, 125, 0.17)");
    expect(addColorStop).toHaveBeenCalledWith(0.53, "rgba(216, 142, 125, 0.09)");
    const buffers = new Set(drawImage.mock.calls.map(([image]) => image));
    const initialAllocations = canvasAllocations();
    expect(initialAllocations).toBe(buffers.size + 1);
    expect(buffers.size).toBeLessThanOrEqual(8);

    await click("memory.graphCrystalMask");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    ellipse.mockClear();
    setLineDash.mockClear();
    addColorStop.mockClear();
    await act(async () => paintFrame());
    expect(ellipse).not.toHaveBeenCalled();
    expect(setLineDash).not.toHaveBeenCalled();
    expect(addColorStop).not.toHaveBeenCalledWith(0, "rgba(216, 142, 125, 0.17)");
    expect(canvasAllocations()).toBe(initialAllocations);

    await click("memory.graphCrystalMask");
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => paintFrame());
    expect(ellipse).toHaveBeenCalledTimes(2);
    expect(setLineDash).toHaveBeenCalledWith([5, 4]);
    expect(addColorStop).toHaveBeenCalledWith(0, "rgba(216, 142, 125, 0.17)");
    expect(canvasAllocations()).toBe(initialAllocations);
    expect(new Set(drawImage.mock.calls.map(([image]) => image))).toEqual(buffers);

    const legend = host.querySelector<HTMLDetailsElement>("details")!;
    await act(async () => {
      legend.open = true;
      legend.dispatchEvent(new Event("toggle"));
    });
    expect(legend.textContent).toContain("memory.graphCrystalTerritory");
    expect(legend.querySelector(".border-dashed")).not.toBeNull();
  });

  it("keeps the 20 most recently inspected documents in the graph cache", async () => {
    const names = Array.from({ length: 21 }, (_, index) => "note-" + String(index).padStart(2, "0"));
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (args.request.path?.startsWith("/api/v1/fs/tree?uri=" + encodeURIComponent(MEMORY_ROOT))) {
        return { result: names.map((name) => ({ uri: MEMORY_ROOT + "/" + name + ".md", name: name + ".md", isDir: false })) };
      }
      return original(command, args);
    });
    await render();
    await click("memory.graph");
    const inspect = (name: string) => act(async () => host.querySelector<HTMLButtonElement>('aside button[aria-label="' + name + '"]')!.click());
    const reads = (name: string) => invoke.mock.calls.filter(([, { request }]) => request.path ===
      "/api/v1/content/read?uri=" + encodeURIComponent(MEMORY_ROOT + "/" + name + ".md")).length;
    for (const name of names.slice(0, 20)) await inspect(name);
    await inspect(names[0]);
    await inspect(names[20]);
    await inspect(names[0]);
    await inspect(names[1]);
    expect(reads(names[0])).toBe(1);
    expect(reads(names[1])).toBe(2);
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
    const sidecarReads = () => invoke.mock.calls.filter(([, { request }]) => request.path === sidecarRead).length;
    expect(explorerReads()).toBe(1);
    expect(sidecarReads()).toBe(1);
    await click("memory.importHistory");
    await click("memory.importHistoryConfirm");
    expect(explorerReads()).toBe(2);
    expect(sidecarReads()).toBe(2);
  });
});
