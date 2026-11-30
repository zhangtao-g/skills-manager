import { MEMORY_ROOT, memoryApi, normalizeMemoryUri as canonical, type MemoryDirectoryEntry } from "./memory";

export type GraphNodeKind = "root" | "memory" | "resource" | "entity" | "project" | "skill" | "folder";
export type GraphEdgeKind = "hierarchy" | "relation" | "project" | "topic";

export interface MemoryGraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  uri?: string;
  abstract?: string;
  summary?: string;
  degree: number;
  isDir?: boolean;
}

export interface MemoryGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  label?: string;
  weight: number;
}

export interface MemoryGraph {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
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
  { uri: "viking://agent/skills", label: "memory.graphSkillRoot", kind: "skill" },
] as const;

const relationsUri = MEMORY_ROOT + "/graph_relations.json";
const isVikingUri = (uri: string) => /^viking:\/\/[^\s?#\\]+$/u.test(uri);
const parentUri = (uri: string) => uri.slice(0, uri.lastIndexOf("/"));
const abstractFile = (uri: string) => uri.endsWith("/.abstract.md");
const titleCase = (label: string) => label.trim().normalize("NFKC").toLowerCase();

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

function withDegrees(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[]): MemoryGraph {
  const degree = new Map<string, number>();
  for (const { source, target } of edges) {
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  return { nodes: nodes.map((node) => ({ ...node, degree: degree.get(node.id) ?? 0 })), edges };
}

export function buildMemoryGraph({ trees, relationsJson, markdownContents, hideFolders = false }: {
  trees: Readonly<Record<string, readonly MemoryDirectoryEntry[] | undefined>>;
  relationsJson?: unknown;
  markdownContents?: Readonly<Record<string, string>>;
  hideFolders?: boolean;
}): MemoryGraph {
  const nodes = new Map<string, MemoryGraphNode>();
  const edges = new Map<string, MemoryGraphEdge>();
  const aliases = new Map<string, string>();
  const summaries = new Map<string, string[]>();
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
    const entries = (trees[root.uri] ?? []).filter((entry) => typeof entry.uri === "string");
    const children = entries.filter(({ uri }) => {
      const id = canonical(uri);
      return id.startsWith(root.uri + "/") && id !== relationsUri && !abstractFile(id) && !id.endsWith("/.overview.md");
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
  for (const item of Array.isArray(relations.entities) ? relations.entities : []) {
    const entity = object(item);
    const id = canonical(text(entity.id) || text(entity.uri) || text(entity.name));
    if (!id) continue;
    const uri = canonical(text(entity.uri) || (isVikingUri(id) ? id : ""));
    if ((entity.kind === "memory" || entity.kind === "resource") && !nodes.has(uri)) continue;
    const target = entity.kind !== "project" && uri && nodes.has(uri) ? uri : id;
    aliases.set(id, target);
    const existing = nodes.get(target);
    if (existing) {
      if (existing.kind === "project") existing.label = text(entity.label) || text(entity.name) || existing.label;
      existing.uri ||= isVikingUri(uri) ? uri : undefined;
      existing.abstract ||= text(entity.abstract) || undefined;
      existing.summary ||= text(entity.summary) || undefined;
      continue;
    }
    addNode({
      id: target, label: text(entity.label) || text(entity.name) || basename(target.replace(/^project:/, "")),
      kind: entity.kind === "project" ? "project" : "entity",
      uri: isVikingUri(uri) ? uri : undefined,
      abstract: text(entity.abstract) || undefined,
      summary: text(entity.summary) || undefined,
    });
  }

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
  for (const item of Array.isArray(relations.relations) ? relations.relations : []) {
    const relation = object(item);
    const source = resolve(text(relation.source));
    const target = resolve(text(relation.target));
    if (!source || !target) continue;
    const label = text(relation.relation) || text(relation.label) || undefined;
    const kind = relation.kind === "project" || label === "contains_session" || nodes.get(source)?.kind === "project" ||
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
  if (!hideFolders) return withDegrees([...nodes.values()], [...edges.values()]);

  const parents = new Map<string, string>();
  const semantic = new Set<string>();
  for (const { source, target, kind } of edges.values()) {
    if (kind === "hierarchy") parents.set(target, source);
    else {
      semantic.add(source);
      semantic.add(target);
    }
  }
  const visible = (id: string) => nodes.get(id)?.kind !== "folder" || semantic.has(id);
  for (const [id, edge] of edges) {
    if (!visible(edge.source) || !visible(edge.target)) edges.delete(id);
  }
  for (const [id, parent] of parents) {
    if (!visible(id) || visible(parent)) continue;
    let ancestor: string | undefined = parent;
    while (ancestor && !visible(ancestor)) ancestor = parents.get(ancestor);
    if (ancestor) addEdge(ancestor, id, "hierarchy");
  }
  const retained = new Set([...edges.values()].flatMap(({ source, target }) => [source, target]));
  return withDegrees([...nodes.values()].filter(({ id, kind }) =>
    visible(id) && (kind !== "root" || retained.has(id))), [...edges.values()]);
}

export function graphNeighbors(edges: MemoryGraphEdge[], ids: ReadonlySet<string>) {
  const neighbors = new Set<string>();
  for (const { source, target } of edges) {
    if (ids.has(source)) neighbors.add(target);
    if (ids.has(target)) neighbors.add(source);
  }
  return neighbors;
}

export function filterMemoryGraph(graph: MemoryGraph, query: string, kinds: ReadonlySet<GraphNodeKind>) {
  const term = titleCase(query);
  const eligible = new Set(graph.nodes.filter(({ kind }) => kinds.has(kind)).map(({ id }) => id));
  const matches = new Set(graph.nodes.filter((node) => eligible.has(node.id) && term &&
    [node.label, node.uri, node.abstract, node.summary].some((value) => value && titleCase(value).includes(term)))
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
const DOCUMENT_LIMIT = 24;

export async function loadMemoryGraph() {
  const results = await Promise.allSettled(roots.map(({ uri }) => memoryApi<MemoryDirectoryEntry[]>(
    "/fs/tree?uri=" + encodeURIComponent(uri) + "&level_limit=16&limit=" + TREE_LIMIT,
  ).then((page) => {
    if (!Array.isArray(page.result)) throw new Error("Unexpected OpenViking tree response");
    return page;
  })));
  const failures = results.filter((result) => result.status === "rejected" && !/\bHTTP 404\b/.test(String(result.reason)));
  if (failures.length === roots.length) throw new Error("Could not load OpenViking trees");
  const trees = Object.fromEntries(results.map((result, index) => [
    roots[index].uri, result.status === "fulfilled" ? result.value.result : [],
  ]));
  const limited = results.some((result) => result.status === "fulfilled" && result.value.has_more);
  const read = (uri: string, level = "read", limit?: number) =>
    memoryApi<string>("/content/" + level + "?uri=" + encodeURIComponent(uri) + (limit ? "&limit=" + limit : ""))
      .then(({ result }) => typeof result === "string" ? result : "")
      .catch(() => "");
  const scan = roots.slice(0, 2).flatMap(({ uri }) => trees[uri].filter((entry) =>
    typeof entry.uri === "string" && canonical(entry.uri) !== relationsUri &&
    (entry.isDir ? !entry.abstract : /\.md$/i.test(entry.uri) && !entry.uri.endsWith("/.overview.md")))
    .sort((left, right) => Number(left.isDir) - Number(right.isDir))
    .slice(0, DOCUMENT_LIMIT / 2));
  const relationRead = read(relationsUri);
  const markdownContents: Record<string, string> = {};
  for (let start = 0; start < scan.length; start += 6) {
    await Promise.all(scan.slice(start, start + 6).map(async ({ uri, isDir }) => {
      const content = await read(uri, isDir ? "abstract" : "read", isDir ? undefined : 100);
      if (content) markdownContents[isDir ? canonical(uri) + "/.abstract.md" : uri] = content.slice(0, 16_384);
    }));
  }
  return { trees, relationsJson: await relationRead, markdownContents, limited, failures: failures.length };
}

export function graphNodeRadius(node: MemoryGraphNode) {
  return Math.min(20, (node.kind === "root" ? 14 : node.kind === "project" ? 12 : 8) + Math.sqrt(node.degree) * 1.8);
}

const turn = Math.PI * 2;
const gap = 72;
const order = (a: MemoryGraphNode, b: MemoryGraphNode) =>
  b.degree - a.degree || (a.id < b.id ? -1 : Number(a.id !== b.id));

export function computeRadialLayout(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[], width: number, height: number): PositionedNode[] {
  const hubs = nodes.filter(({ kind, degree }) => kind === "root" || kind === "entity" || kind === "project" || degree >= 4).sort(order);
  const hubIds = new Set(hubs.map(({ id }) => id));
  const anchors = new Map<string, number>();
  const positioned = new Map<string, PositionedNode>();
  const place = (node: MemoryGraphNode, radius: number, angle: number) => positioned.set(node.id, {
    ...node, x: width / 2 + radius * Math.cos(angle), y: height / 2 + radius * Math.sin(angle), vx: 0, vy: 0,
  });
  let radius = 82;
  for (let start = 0; start < hubs.length; radius += gap) {
    const ring = hubs.slice(start, start + Math.floor(turn * radius / gap));
    ring.forEach((node, index) => {
      const angle = turn * index / ring.length - Math.PI / 2;
      anchors.set(node.id, angle);
      place(node, radius, angle);
    });
    start += ring.length;
  }
  const preferred = new Map<string, { score: number; angle: number }>();
  for (const edge of edges) {
    const [hub, leaf] = hubIds.has(edge.source) ? [edge.source, edge.target] : [edge.target, edge.source];
    const angle = anchors.get(hub);
    const score = edge.kind === "project" ? 3 : edge.kind === "hierarchy" ? 1 : 2;
    if (angle !== undefined && score > (preferred.get(leaf)?.score ?? 0)) preferred.set(leaf, { score, angle });
  }
  const angleOf = (node: MemoryGraphNode) => preferred.get(node.id)?.angle ?? 0;
  const leaves = nodes.filter(({ id }) => !hubIds.has(id)).sort((a, b) => angleOf(a) - angleOf(b) || order(a, b));
  for (let start = 0; start < leaves.length; radius += gap) {
    const ring = leaves.slice(start, start + Math.floor(turn * radius / gap));
    const spacing = turn / ring.length;
    const phase = ring.reduce((sum, node, index) => sum + angleOf(node) - index * spacing, 0) / ring.length;
    ring.forEach((node, index) => place(node, radius, phase + index * spacing));
    start += ring.length;
  }
  if (nodes.length === 1) place(nodes[0], 0, 0);
  return nodes.map(({ id }) => positioned.get(id)!);
}

export function stepForceLayout(
  nodes: PositionedNode[], edges: MemoryGraphEdge[], width: number, height: number, alpha: number,
) {
  // Semi-implicit integration with local repulsion keeps the per-frame work bounded
  // by spatial density. Springs and center gravity organize distant clusters.
  const cellSize = 110;
  const grid = new Map<string, number[]>();
  const cellKey = (x: number, y: number) => x + ":" + y;
  const cells = nodes.map(({ x, y }, index) => {
    const cell = [Math.floor(x / cellSize), Math.floor(y / cellSize)] as const;
    const key = cellKey(...cell);
    const cellNodes = grid.get(key);
    if (cellNodes) cellNodes.push(index);
    else grid.set(key, [index]);
    return cell;
  });
  const indices = new Map(nodes.map(({ id }, index) => [id, index]));
  const forces = nodes.map(({ x, y }) => ({ x: (width / 2 - x) * 0.003, y: (height / 2 - y) * 0.003 }));
  const radii = nodes.map(graphNodeRadius);
  function applyPair(i: number, j: number, dx: number, dy: number, distance: number, strength: number) {
    const x = dx * strength / distance;
    const y = dy * strength / distance;
    forces[i].x += x;
    forces[i].y += y;
    forces[j].x -= x;
    forces[j].y -= y;
  }
  nodes.forEach((node, i) => {
    const [cx, cy] = cells[i];
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (const j of grid.get(cellKey(x, y)) ?? []) {
          if (j <= i) continue;
          const dx = nodes[j].x - node.x || 0.01;
          const dy = nodes[j].y - node.y;
          const distance = Math.hypot(dx, dy);
          if (distance >= cellSize) continue;
          const overlap = Math.max(0, radii[i] + radii[j] + 12 - distance);
          applyPair(i, j, dx, dy, distance, -900 / (distance * distance + 30) - overlap * 0.24);
        }
      }
    }
  });
  for (const { source, target, weight, kind } of edges) {
    const i = indices.get(source);
    const j = indices.get(target);
    if (i === undefined || j === undefined) continue;
    const dx = nodes[j].x - nodes[i].x;
    const dy = nodes[j].y - nodes[i].y;
    const rest = (kind === "hierarchy" ? 116 : 94) + radii[i] + radii[j];
    const distance = Math.hypot(dx, dy) || 1;
    applyPair(i, j, dx, dy, distance, (distance - rest) * 0.016 * Math.min(3, Math.sqrt(weight)));
  }
  return nodes.map((node, index) => {
    const force = forces[index];
    const vx = Math.max(-18, Math.min(18, (node.vx + force.x * alpha) * 0.8));
    const vy = Math.max(-18, Math.min(18, (node.vy + force.y * alpha) * 0.8));
    return { ...node, x: node.fx ?? node.x + vx, y: node.fy ?? node.y + vy, vx: node.fx === undefined ? vx : 0, vy: node.fy === undefined ? vy : 0 };
  });
}
