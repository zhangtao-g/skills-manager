import { MEMORY_ROOT, memoryApi, normalizeMemoryUri as canonical, type MemoryDirectoryEntry } from "./memory";
import {
  AGENT_SOURCES_URI, agentLabel, agentsForUri, knownAgentLabels, loadAgentSources,
  normalizeAgentSlug, parseAgentSlugs, parseAgentSources, type AgentSources,
} from "./agentSources";

export type GraphNodeKind = "root" | "crystal" | "project" | "agent" | "entity" | "memory" | "resource" | "folder";
export type GraphEdgeKind = "hierarchy" | "crystal" | "project" | "topic" | "relation";

export const MORANDI_SILK_PALETTE = {
  rose: { mist: "183, 128, 140", pearl: "#bd8793", shade: "#794c5b" },
  champagne: { mist: "185, 155, 113", pearl: "#c7a879", shade: "#7b6040" },
  lilac: { mist: "141, 127, 182", pearl: "#a99ac5", shade: "#605477" },
  ice: { mist: "111, 160, 174", pearl: "#8eb2bb", shade: "#426b79" },
  slate: { mist: "113, 139, 163", pearl: "#91a6b9", shade: "#495e73" },
  mauve: { mist: "164, 119, 159", pearl: "#b38cab", shade: "#744f6d" },
} as const;

const palettes = Object.keys(MORANDI_SILK_PALETTE) as (keyof typeof MORANDI_SILK_PALETTE)[];

export function clusterPalette(palette?: string) {
  return palettes.find((hue) => hue === palette) ?? "slate";
}

export interface MemoryGraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  uri?: string;
  abstract?: string;
  summary?: string;
  degree: number;
  isDir?: boolean;
  cluster?: string;
  level?: number;
  evidenceCount?: number;
  sourceAgents?: string[];
}

export interface MemoryGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  label?: string;
  weight: number;
}

export type MemoryGraphCluster = {
  id: string;
  label: string;
  palette: string;
  count: number;
  crystalIds: string[];
  summary?: string;
};

export interface MemoryGraph {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  clusters: MemoryGraphCluster[];
  agentLabels?: Record<string, string>;
}

export interface PositionedNode extends MemoryGraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx?: number;
  fy?: number;
}

const roots = [
  { uri: MEMORY_ROOT, label: "memory.graphMemoryRoot", kind: "memory" },
  { uri: "viking://resources", label: "memory.graphResourceRoot", kind: "resource" },
  { uri: "viking://agent/skills", label: "memory.graphSkillRoot", kind: "resource" },
] as const;

const relationsUri = MEMORY_ROOT + "/graph_relations.json";
const isVikingUri = (uri: string) => /^viking:\/\/[^\s?#\\]+$/u.test(uri);
const parentUri = (uri: string) => uri.slice(0, uri.lastIndexOf("/"));
const abstractFile = (uri: string) => uri.endsWith("/.abstract.md");
const titleCase = (label: string) => label.trim().normalize("NFKC").toLowerCase();

function graphAgentSlug({ id, kind }: Pick<MemoryGraphNode, "id" | "kind">) {
  return kind === "agent" || id.startsWith("agent:") ? normalizeAgentSlug(id.replace(/^agent:/, "")) : undefined;
}

function basename(uri: string) {
  const name = uri.slice(uri.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function documentLabel(uri: string, name: string) {
  return (/^skill\.md$/i.test(name) ? basename(parentUri(uri)) : name.replace(/\.md$/i, "")) || name;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function parseRelations(value: unknown) {
  if (typeof value === "string") {
    try {
      return object(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return object(value);
}

function nonnegativeInteger(value: unknown) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 ? Math.floor(number) : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function withDegrees(graph: MemoryGraph): MemoryGraph {
  const degree = new Map<string, number>();
  for (const { source, target } of graph.edges) {
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const next = degree.get(node.id) ?? 0;
      return next === node.degree ? node : { ...node, degree: next };
    }),
  };
}

export function buildMemoryGraph({
  trees, relationsJson, agentSourcesJson, agentSources = parseAgentSources(agentSourcesJson), markdownContents, hideFolders = false,
}: {
  trees: Readonly<Record<string, readonly (MemoryDirectoryEntry & { cluster?: string })[] | undefined>>;
  relationsJson?: unknown;
  agentSourcesJson?: unknown;
  agentSources?: AgentSources;
  markdownContents?: Readonly<Record<string, string>>;
  hideFolders?: boolean;
}): MemoryGraph {
  const nodes = new Map<string, MemoryGraphNode>();
  const edges = new Map<string, MemoryGraphEdge>();
  const aliases = new Map<string, string>();
  const projectAffinity = new Map<string, string>();
  const summaries = new Map<string, string[]>();
  const agentLabels = new Map(knownAgentLabels);
  const addNode = (node: Omit<MemoryGraphNode, "degree">) => {
    if (!nodes.has(node.id)) nodes.set(node.id, { ...node, degree: 0 });
  };
  const addEdge = (source: string, target: string, kind: GraphEdgeKind, label?: string, weight = 1) => {
    if (source === target || !nodes.has(source) || !nodes.has(target)) return;
    const id = JSON.stringify([source, target, kind, label]);
    const existing = edges.get(id);
    edges.set(id, { id, source, target, kind, label, weight: Math.max(existing?.weight ?? 0, weight) });
  };
  const contents = new Map(Object.entries(markdownContents ?? {}).map(([uri, content]) => [canonical(uri), content]));
  for (const root of roots) {
    const entries = (trees[root.uri] ?? []).filter((entry) => entry && typeof entry.uri === "string");
    const children = entries.filter(({ uri }) => {
      const id = canonical(uri);
      return id.startsWith(root.uri + "/") && id !== relationsUri && id !== AGENT_SOURCES_URI &&
        !abstractFile(id) && !id.endsWith("/.overview.md");
    });
    if (!children.length) continue;
    const rootEntry = entries.find(({ uri }) => canonical(uri) === root.uri);
    addNode({ id: root.uri, uri: root.uri, label: root.label, kind: "root", isDir: true, abstract: rootEntry?.abstract });
    for (const entry of children) {
      const id = canonical(entry.uri);
      const name = text(entry.name) || basename(id);
      addNode({
        id, uri: entry.uri, label: entry.isDir ? name : documentLabel(id, name),
        kind: entry.isDir ? "folder" : root.kind, isDir: entry.isDir,
        abstract: text(entry.abstract) || undefined,
        cluster: text(entry.cluster) || undefined,
      });
    }
    for (const entry of children) {
      const id = canonical(entry.uri);
      let parent = parentUri(id);
      while (parent !== root.uri && !nodes.has(parent)) parent = parentUri(parent);
      addEdge(parent, id, "hierarchy");
      const history = /^viking:\/\/resources\/history\/[^/]+\/([^/]+)\/.+/.exec(id);
      if (history && !entry.isDir) {
        const project = "project:" + history[1];
        addNode({ id: project, label: basename(history[1]), kind: "project" });
        addEdge(project, id, "project", "contains_session");
      }
    }
    for (const entry of entries) {
      const id = canonical(entry.uri);
      if (!abstractFile(id) || !text(entry.abstract)) continue;
      summaries.set(parentUri(id), [text(entry.abstract)]);
    }
  }

  const relations = parseRelations(relationsJson);
  for (const item of list(relations.entities)) {
    const entity = object(item);
    const id = canonical(text(entity.id) || text(entity.uri) || text(entity.name));
    if (!id) continue;
    const uri = canonical(text(entity.uri) || (isVikingUri(id) ? id : ""));
    if ((entity.kind === "memory" || entity.kind === "resource") && !nodes.has(uri)) continue;
    const entityKind = entity.kind === "agent" || entity.kind === "project" || entity.kind === "crystal" ? entity.kind : "entity";
    const target = entityKind !== "project" && entityKind !== "agent" && uri && nodes.has(uri) ? uri : id;
    aliases.set(id, target);
    const project = text(entity.project_id) || text(entity.project);
    if (project) projectAffinity.set(target, project);
    const cluster = text(entity.cluster) || undefined;
    const level = nonnegativeInteger(entity.level);
    const evidenceCount = nonnegativeInteger(entity.evidence_count ?? entity.evidenceCount);
    const slug = graphAgentSlug({ id: target, kind: entityKind });
    const label = text(entity.label) || text(entity.name);
    if (slug && label) agentLabels.set(slug, label);
    const sourceAgents = [...new Set([...parseAgentSlugs(entity.source_agents), ...parseAgentSlugs(entity.sourceAgents)])];
    const existing = nodes.get(target);
    if (existing) {
      if (entityKind === "crystal" || entityKind === "agent") existing.kind = entityKind;
      if (label && (existing.kind === "crystal" || existing.kind === "project" || existing.kind === "agent")) existing.label = label;
      existing.uri ||= isVikingUri(uri) ? uri : undefined;
      existing.abstract ||= text(entity.abstract) || undefined;
      existing.summary = text(entity.summary) || existing.summary;
      existing.cluster = cluster ?? existing.cluster;
      existing.level = level ?? existing.level;
      existing.evidenceCount = evidenceCount ?? existing.evidenceCount;
      if (sourceAgents.length) existing.sourceAgents = [...new Set([...(existing.sourceAgents ?? []), ...sourceAgents])];
      continue;
    }
    addNode({
      id: target, label: label || (slug ? agentLabel(slug, agentSources.labels) : basename(target.replace(/^project:/, ""))),
      kind: entityKind,
      uri: isVikingUri(uri) ? uri : undefined,
      abstract: text(entity.abstract) || undefined,
      summary: text(entity.summary) || undefined,
      cluster, level, evidenceCount,
      ...(sourceAgents.length ? { sourceAgents } : {}),
    });
  }
  for (const [slug, label] of agentSources.labels) agentLabels.set(slug, label);

  const titles = new Map<string, string | null>();
  function indexTitle(title: string, id: string) {
    const key = titleCase(title);
    if (!key) return;
    const previous = titles.get(key);
    titles.set(key, previous === undefined || previous === id ? id : null);
  }
  for (const node of nodes.values()) {
    indexTitle(node.label, node.id);
    if (node.uri) indexTitle(basename(node.uri), node.id);
  }
  function resolve(value: string) {
    const key = canonical(value);
    return aliases.get(key) ?? (nodes.has(key) ? key : titles.get(titleCase(value)));
  }
  function addRecordingAgent(reference: string) {
    const id = canonical(reference);
    const slug = graphAgentSlug({ id, kind: "entity" });
    if (!slug) return;
    const label = agentLabel(slug, agentLabels);
    addNode({ id, label, kind: "agent" });
    indexTitle(label, id);
    return id;
  }
  for (const item of list(relations.relations)) {
    const relation = object(item);
    const sourceRef = text(relation.source);
    const targetRef = text(relation.target);
    let source = resolve(sourceRef);
    let target = resolve(targetRef);
    const label = text(relation.relation) || text(relation.label) || undefined;
    if (label === "recorded_by") {
      // Some relation indexes reference an agent ID without declaring its entity.
      if (!source && target) source = addRecordingAgent(sourceRef);
      if (!target && source) target = addRecordingAgent(targetRef);
    }
    if (!source || !target) continue;
    const kind = label === "recorded_by" ? "relation" : relation.kind === "crystal" || label === "crystallizes" ? "crystal" :
      relation.kind === "project" || label === "contains_session" || nodes.get(source)?.kind === "project" ||
      nodes.get(target)?.kind === "project" ? "project" : relation.kind === "topic" || label === "shares_topic" ? "topic" : "relation";
    const weight = typeof relation.weight === "number" && Number.isFinite(relation.weight) && relation.weight > 0
      ? relation.weight : 1;
    addEdge(source, target, kind, label, weight);
  }

  for (const [uri, content] of contents) {
    if (abstractFile(uri)) summaries.set(parentUri(uri), [content, ...(summaries.get(parentUri(uri)) ?? [])]);
  }
  for (const node of [...nodes.values()]) {
    const summary = summaries.get(node.id)?.[0];
    if (summary && !node.abstract) node.abstract = summary;
    const documents = [...new Set([node.abstract, node.summary, ...(summaries.get(node.id) ?? []), contents.get(node.id)])];
    for (const document of documents) {
      if (!document) continue;
      for (const [, wiki, uri] of document.matchAll(/\[\[([^\]\r\n]+)\]\]|(viking:\/\/[^\s<>"'[\]()]+)/gu)) {
        const term = wiki ? wiki.split(/[|#]/, 1)[0].trim() : uri.replace(/[.,;:!?，。；！？]+$/u, "").split(/[?#]/, 1)[0];
        if (!term) continue;
        let target = resolve(term);
        if (target === undefined && wiki && !term.includes("/") && term.length <= 200) {
          target = "entity:" + titleCase(term);
          addNode({ id: target, label: term, kind: "entity" });
          indexTitle(term, target);
        }
        if (target) addEdge(node.id, target, "topic");
      }
    }
  }
  const clusters = new Map<string, MemoryGraphCluster>();
  const declaredCounts = new Set<string>();
  function addCluster(id: string, label: string, palette?: string, count?: number, summary?: string) {
    if (clusters.has(id)) return;
    const hue = palettes.find((hue) => hue === palette?.toLowerCase()) ?? palettes[clusters.size % palettes.length];
    clusters.set(id, { id, label, palette: hue, count: count ?? 0, crystalIds: [], summary });
    if (count !== undefined) declaredCounts.add(id);
  }
  const clusterRecords = Array.isArray(relations.clusters)
    ? relations.clusters.map((value) => ["", value] as const) : Object.entries(object(relations.clusters));
  for (const [key, value] of clusterRecords) {
    const cluster = object(value);
    const id = text(cluster.id) || key.trim();
    if (!id || clusters.has(id)) continue;
    addCluster(id, text(cluster.label) || id, text(cluster.palette), nonnegativeInteger(cluster.count), text(cluster.summary) || undefined);
    const crystalIds = list(cluster.crystalIds ?? cluster.crystal_ids);
    const membership = [...crystalIds, ...list(cluster.nodeIds ?? cluster.node_ids), ...list(cluster.members)];
    for (const member of membership) {
      const resolved = resolve(text(member) || text(object(member).id) || text(object(member).uri));
      const node = resolved ? nodes.get(resolved) : undefined;
      if (node && node.kind !== "root") node.cluster ||= id;
    }
  }
  function shareCluster(anchor: MemoryGraphNode, member: MemoryGraphNode) {
    if (member.kind !== "root" && member.kind !== "project" && !member.cluster) member.cluster = anchor.cluster;
  }
  function linkCrystalsToEvidence() {
    for (const { source, target, kind } of edges.values()) {
      if (kind !== "crystal") continue;
      const from = nodes.get(source)!;
      const to = nodes.get(target)!;
      if (from.kind !== "crystal" && to.kind !== "crystal") continue;
      shareCluster(from, to);
      shareCluster(to, from);
    }
  }
  // Explicit crystal membership takes priority over project affinity.
  linkCrystalsToEvidence();
  for (const node of nodes.values()) {
    if (node.kind !== "project" || node.cluster) continue;
    const slug = node.id.replace(/^project:/, "");
    node.cluster = clusters.has(slug) ? slug : node.id;
  }
  for (const [id, project] of projectAffinity) {
    const anchor = nodes.get(resolve(project) ?? resolve("project:" + project) ?? "");
    if (anchor?.kind === "project") shareCluster(anchor, nodes.get(id)!);
  }
  for (const { source, target, kind } of edges.values()) {
    if (kind !== "project") continue;
    const from = nodes.get(source)!;
    const to = nodes.get(target)!;
    if (from.kind === "project") shareCluster(from, to);
    if (to.kind === "project") shareCluster(to, from);
  }
  linkCrystalsToEvidence();
  for (const node of nodes.values()) {
    if (node.cluster && !clusters.has(node.cluster)) {
      const project = nodes.get(node.cluster);
      addCluster(node.cluster, project?.kind === "project" ? project.label : node.cluster);
    }
  }
  for (const node of nodes.values()) {
    const cluster = node.cluster && clusters.get(node.cluster);
    if (!cluster) continue;
    if (!declaredCounts.has(cluster.id)) cluster.count++;
    if (node.kind === "crystal") cluster.crystalIds.push(node.id);
  }
  for (const node of nodes.values()) {
    const agents = agentsForUri(agentSources, node.uri ?? node.id, node.isDir);
    if (agents.length) node.sourceAgents = [...new Set([...(node.sourceAgents ?? []), ...agents])];
  }
  for (const { source, target, label } of edges.values()) {
    if (label !== "recorded_by") continue;
    const from = nodes.get(source)!;
    const to = nodes.get(target)!;
    const fromAgent = graphAgentSlug(from);
    const toAgent = graphAgentSlug(to);
    const agent = fromAgent ?? toAgent;
    if (!agent || (fromAgent && toAgent)) continue;
    const recorded = fromAgent ? to : from;
    if (!recorded.sourceAgents?.includes(agent)) (recorded.sourceAgents ??= []).push(agent);
  }
  const graph = withDegrees({
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    clusters: [...clusters.values()],
    agentLabels: Object.fromEntries(agentLabels),
  });
  return hideFolders ? collapseMemoryGraph(graph) : graph;
}

export function collapseMemoryGraph(graph: MemoryGraph): MemoryGraph {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const parents = new Map<string, string>();
  const semantic = new Set<string>();
  for (const { source, target, kind } of graph.edges) {
    if (kind === "hierarchy") parents.set(target, source);
    else {
      semantic.add(source);
      semantic.add(target);
    }
  }
  const visible = (id: string) => nodes.get(id)?.kind !== "folder" || semantic.has(id);
  const edges = graph.edges.filter(({ source, target }) => visible(source) && visible(target));
  for (const [id, parent] of parents) {
    if (!visible(id) || visible(parent)) continue;
    let ancestor: string | undefined = parent;
    while (ancestor && !visible(ancestor)) ancestor = parents.get(ancestor);
    if (ancestor) edges.push({ id: JSON.stringify([ancestor, id, "hierarchy", undefined]), source: ancestor, target: id, kind: "hierarchy", weight: 1 });
  }
  const retained = new Set(edges.flatMap(({ source, target }) => [source, target]));
  return withDegrees({
    ...graph,
    nodes: graph.nodes.filter(({ id, kind }) => visible(id) && (kind !== "root" || retained.has(id))),
    edges,
  });
}

export function graphNeighbors(edges: MemoryGraphEdge[], ids: ReadonlySet<string>) {
  const neighbors = new Set<string>();
  for (const { source, target } of edges) {
    if (ids.has(source)) neighbors.add(target);
    if (ids.has(target)) neighbors.add(source);
  }
  return neighbors;
}

export function filterMemoryGraph(graph: MemoryGraph, query: string, kinds: ReadonlySet<GraphNodeKind>, agentFilter?: string) {
  const term = titleCase(query);
  const sourceTerm = normalizeAgentSlug(term);
  const agent = normalizeAgentSlug(agentFilter);
  const labels = graph.agentLabels;
  const label = (slug: string) => labels && Object.hasOwn(labels, slug) ? labels[slug] : agentLabel(slug);
  const eligible = new Set(graph.nodes.filter((node) => kinds.has(node.kind) &&
    (!agent || node.sourceAgents?.includes(agent) || graphAgentSlug(node) === agent)).map(({ id }) => id));
  const matches = new Set(graph.nodes.filter((node) => eligible.has(node.id) && term &&
    ([node.label, node.uri, node.abstract, node.summary].some((value) => value && titleCase(value).includes(term)) ||
      node.sourceAgents?.some((slug) => slug === sourceTerm || slug.includes(term) || titleCase(label(slug)).includes(term))))
    .map(({ id }) => id));
  const nearby = term ? new Set([...matches, ...graphNeighbors(graph.edges, matches)]) : eligible;
  const visible = new Set([...nearby].filter((id) => eligible.has(id)));
  return {
    nodes: graph.nodes.filter(({ id }) => visible.has(id)),
    edges: graph.edges.filter(({ source, target }) => visible.has(source) && visible.has(target)),
    matches,
  };
}

const TREE_LIMIT = 400;
const ROOT_LIMIT = 2400;

async function loadTree(uri: string) {
  const entries: MemoryDirectoryEntry[] = [];
  let hasMore = false;
  do {
    try {
      const page = await memoryApi<MemoryDirectoryEntry[]>(
        "/fs/tree?uri=" + encodeURIComponent(uri) + "&level_limit=16&limit=" + TREE_LIMIT + "&offset=" + entries.length,
      );
      if (!Array.isArray(page.result)) throw new Error("Unexpected OpenViking tree response");
      const remaining = ROOT_LIMIT - entries.length;
      hasMore = page.has_more === true || page.result.length > remaining;
      entries.push(...page.result.slice(0, remaining));
      if (!page.result.length) break;
    } catch (error) {
      if (!entries.length) throw error;
      return { entries, limited: true, failed: true };
    }
  } while (hasMore && entries.length < ROOT_LIMIT);
  return { entries, limited: hasMore, failed: false };
}

export async function loadMemoryGraph() {
  const relationRead = memoryApi<unknown>("/content/read?uri=" + encodeURIComponent(relationsUri))
    .then(({ result }) => result)
    .catch(() => undefined);
  const [results, relationsJson, agentSources] = await Promise.all([
    Promise.allSettled(roots.map(({ uri }) => loadTree(uri))),
    relationRead,
    loadAgentSources(),
  ]);
  const failedRoots = results.filter((result) => result.status === "rejected" && !/\bHTTP 404\b/.test(String(result.reason)));
  if (failedRoots.length === roots.length) throw new Error("Could not load OpenViking trees");
  const trees = Object.fromEntries(results.map((result, index) => [
    roots[index].uri, result.status === "fulfilled" ? result.value.entries : [],
  ]));
  const loaded = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  return {
    trees, relationsJson, agentSources, markdownContents: {},
    limited: loaded.some(({ limited }) => limited),
    failures: failedRoots.length + loaded.filter(({ failed }) => failed).length,
  };
}

export function graphNodeRadius(node: MemoryGraphNode) {
  if (node.kind === "crystal") return 11 + Math.min(7, (node.level ?? 1) * 1.5 + Math.sqrt(node.evidenceCount ?? 4) * 0.65);
  const degree = Math.sqrt(node.degree);
  if (node.kind === "root" || node.kind === "project" || node.kind === "agent") return 7 + Math.min(4, degree * 0.9);
  if (node.kind === "entity") return 4.5 + Math.min(4.5, degree * 0.8);
  return 2.6 + Math.min(2.6, degree * 0.45);
}

const turn = Math.PI * 2;
const hubRank = ({ kind }: MemoryGraphNode) => kind === "crystal" ? 3 : kind === "project" || kind === "agent" ? 2 : kind === "entity" ? 1 : 0;
const order = (a: MemoryGraphNode, b: MemoryGraphNode) =>
  hubRank(b) - hubRank(a) || (b.level ?? 0) - (a.level ?? 0) || b.degree - a.degree ||
  (a.id < b.id ? -1 : Number(a.id !== b.id));

export function computeRadialLayout(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[], width: number, height: number): PositionedNode[] {
  const origin = { x: width / 2, y: height / 2 };
  if (nodes.length <= 1) return nodes.map((node) => ({ ...node, ...origin, vx: 0, vy: 0 }));

  const groups = new Map<string, MemoryGraphNode[]>();
  const positioned = new Map<string, PositionedNode>();
  const occupied = new Set<string>();
  const place = (node: MemoryGraphNode, center: { x: number; y: number }, radius: number, angle: number) => {
    let x = center.x + radius * Math.cos(angle);
    const y = center.y + radius * Math.sin(angle);
    while (occupied.has(x + ":" + y)) x += 0.01;
    occupied.add(x + ":" + y);
    const point = { ...node, x, y, vx: 0, vy: 0 };
    positioned.set(node.id, point);
    return point;
  };
  const ordered = [...nodes].sort(order);
  const roots = ordered.filter(({ kind }) => kind === "root");
  roots.forEach((node, index) => place(node, origin, roots.length > 1 ? 84 : 0, turn * index / roots.length));
  for (const node of ordered) {
    if (node.kind === "root") continue;
    const id = node.cluster ?? "";
    const group = groups.get(id);
    if (group) group.push(node);
    else groups.set(id, [node]);
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const isHub = (node: MemoryGraphNode) => hubRank(node) > 0 || node.degree >= 4;
  const preferred = new Map<string, { id: string; score: number }>();
  for (const { source, target, kind } of edges) {
    const a = byId.get(source);
    const b = byId.get(target);
    if (!a || !b || a.cluster !== b.cluster) continue;
    const [hub, leaf] = isHub(a) ? [a, b] : [b, a];
    if (!isHub(hub) || isHub(leaf) || leaf.kind === "root") continue;
    const score = (kind === "crystal" ? 12 : kind === "project" ? 8 : kind === "hierarchy" ? 1 : 4) + hubRank(hub);
    if (score > (preferred.get(leaf.id)?.score ?? 0)) preferred.set(leaf.id, { id: hub.id, score });
  }
  const groupIds = [...groups.keys()].sort((a, b) => groups.get(b)!.length - groups.get(a)!.length || a.localeCompare(b));
  const footprints = groupIds.map((id) => 84 + 32 * Math.sqrt(groups.get(id)!.length));
  const rings: { id: string; angle: number; orbit: number }[] = [];
  let inner = 112;
  const orbitSpacing = 1.8;
  for (let start = 0; start < groupIds.length;) {
    const largest = footprints[start];
    const minimumArc = footprints.slice(start, start + 8).reduce((sum, radius) => sum + 2 * radius, 0);
    const orbit = groupIds.length === 1 ? 0 : Math.max(inner + largest, minimumArc / turn * orbitSpacing);
    const budget = turn * orbit / orbitSpacing;
    let end = start + 1;
    let perimeter = largest * 2;
    while (end < groupIds.length && perimeter + 2 * footprints[end] <= budget + 0.001) {
      perimeter += 2 * footprints[end];
      end++;
    }
    let arc = 0;
    for (let i = start; i < end; i++) {
      const angle = turn * (arc + footprints[i]) / perimeter - Math.PI / 2;
      rings.push({ id: groupIds[i], angle, orbit });
      arc += 2 * footprints[i];
    }
    inner = orbit + largest + 90;
    start = end;
  }
  for (const { id, angle, orbit } of rings) {
    const group = groups.get(id)!;
    const center = { x: origin.x + orbit * Math.cos(angle), y: origin.y + orbit * Math.sin(angle) };
    const hubs = group.filter(isHub);
    const centralRadius = roots.length && !orbit ? 132 : 0;
    if (hubs.length) place(hubs[0], center, centralRadius, angle);
    for (let start = 1, ring = 132; start < hubs.length; ring += 96) {
      const count = Math.min(hubs.length - start, Math.floor(turn * ring / 104));
      for (let i = 0; i < count; i++) place(hubs[start + i], center, ring + centralRadius, angle + turn * i / count);
      start += count;
    }

    const fans = new Map<string, MemoryGraphNode[]>();
    for (const leaf of group) {
      if (isHub(leaf)) continue;
      const id = preferred.get(leaf.id)?.id ?? hubs[0]?.id ?? "";
      const fan = fans.get(id);
      if (fan) fan.push(leaf);
      else fans.set(id, [leaf]);
    }
    for (const [anchorId, leaves] of fans) {
      const anchor = positioned.get(anchorId) ?? center;
      const outward = anchor.x === center.x && anchor.y === center.y
        ? angle : Math.atan2(anchor.y - center.y, anchor.x - center.x);
      const spread = orbit || hubs.length > 1 ? Math.PI * 1.45 : turn;
      for (let start = 0, ring = roots.length && !orbit && !anchorId ? 164 : 74; start < leaves.length; ring += 56) {
        const count = Math.min(leaves.length - start, Math.floor(spread * ring / 44));
        for (let i = 0; i < count; i++) {
          place(leaves[start + i], anchor, ring, outward + spread * ((i + 0.5) / count - 0.5));
        }
        start += count;
      }
    }
  }
  return nodes.map(({ id }) => positioned.get(id)!);
}

export function createForceLayout(nodes: PositionedNode[], edges: MemoryGraphEdge[], width: number, height: number) {
  const cellSize = 136;
  const columns = 2 ** 26;
  const grid = new Map<number, number>();
  const next = new Int32Array(nodes.length);
  const cellX = new Float64Array(nodes.length);
  const cellY = new Float64Array(nodes.length);
  const forceX = new Float64Array(nodes.length);
  const forceY = new Float64Array(nodes.length);
  const indices = new Map(nodes.map(({ id }, index) => [id, index]));
  const radii = nodes.map(graphNodeRadius);
  const clusters = new Map<string, { x: number; y: number; weight: number }>();
  const membership = nodes.map((node) => {
    if (!node.cluster) return undefined;
    let cluster = clusters.get(node.cluster);
    if (!cluster) {
      cluster = { x: 0, y: 0, weight: 0 };
      clusters.set(node.cluster, cluster);
    }
    return cluster;
  });
  const springs = edges.flatMap(({ source, target, weight, kind }) => {
    const i = indices.get(source);
    const j = indices.get(target);
    if (i === undefined || j === undefined) return [];
    const sameCluster = membership[i] !== undefined && membership[i] === membership[j];
    return [{
      i, j, rest: (kind === "crystal" ? 94 : kind === "hierarchy" ? 168 : 134) + radii[i] + radii[j],
      strength: (kind === "hierarchy" && !sameCluster ? 0.003 : 0.016) * Math.min(3, Math.sqrt(weight)),
    }];
  });
  function applyPair(i: number, j: number, dx: number, dy: number, strength: number) {
    const x = dx * strength;
    const y = dy * strength;
    forceX[i] += x;
    forceY[i] += y;
    forceX[j] -= x;
    forceY[j] -= y;
  }

  return (alpha: number) => {
    grid.clear();
    for (const cluster of clusters.values()) {
      cluster.x = 0;
      cluster.y = 0;
      cluster.weight = 0;
    }
    nodes.forEach((node, i) => {
      node.x = node.fx ?? node.x;
      node.y = node.fy ?? node.y;
      const x = cellX[i] = Math.floor(node.x / cellSize);
      const y = cellY[i] = Math.floor(node.y / cellSize);
      const key = x * columns + y;
      next[i] = grid.get(key) ?? -1;
      grid.set(key, i);
      const gravity = node.kind === "root" ? 0.02 : membership[i] ? 0.0005 : 0.0018;
      forceX[i] = (width / 2 - node.x) * gravity;
      forceY[i] = (height / 2 - node.y) * gravity;
      const cluster = membership[i];
      if (cluster) {
        const weight = node.kind === "crystal" ? 8 : 1;
        cluster.x += node.x * weight;
        cluster.y += node.y * weight;
        cluster.weight += weight;
      }
    });
    nodes.forEach((node, i) => {
      const cluster = membership[i];
      if (cluster) {
        const cohesion = node.kind === "crystal" ? 0.0025 : 0.0055;
        forceX[i] += (cluster.x / cluster.weight - node.x) * cohesion;
        forceY[i] += (cluster.y / cluster.weight - node.y) * cohesion;
      }
      for (let x = cellX[i] - 1; x <= cellX[i] + 1; x++) {
        for (let y = cellY[i] - 1; y <= cellY[i] + 1; y++) {
          for (let j = grid.get(x * columns + y) ?? -1; j > i; j = next[j]) {
            const dy = nodes[j].y - node.y;
            const dx = nodes[j].x - node.x || (dy === 0 ? 0.01 : 0);
            const squared = dx * dx + dy * dy;
            if (squared >= cellSize * cellSize) continue;
            const distance = Math.sqrt(squared);
            const overlap = Math.max(0, radii[i] + radii[j] + 26 - distance);
            applyPair(i, j, dx, dy, (-1500 / (squared + 64) - overlap * 0.24) / distance);
          }
        }
      }
    });
    for (const { i, j, rest, strength } of springs) {
      const dx = nodes[j].x - nodes[i].x;
      const dy = nodes[j].y - nodes[i].y;
      const distance = Math.hypot(dx, dy) || 1;
      applyPair(i, j, dx, dy, (distance - rest) * strength / distance);
    }
    nodes.forEach((node, i) => {
      node.vx = node.fx === undefined ? Math.max(-18, Math.min(18, (node.vx + forceX[i] * alpha) * 0.8)) : 0;
      node.vy = node.fy === undefined ? Math.max(-18, Math.min(18, (node.vy + forceY[i] * alpha) * 0.8)) : 0;
      node.x = node.fx ?? node.x + node.vx;
      node.y = node.fy ?? node.y + node.vy;
    });
  };
}

export function stepForceLayout(
  nodes: PositionedNode[], edges: MemoryGraphEdge[], width: number, height: number, alpha: number,
) {
  const next = nodes.map((node) => ({ ...node }));
  createForceLayout(next, edges, width, height)(alpha);
  return next;
}
