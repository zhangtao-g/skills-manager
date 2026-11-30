import { memo, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Copy, ExternalLink, Maximize2, Minus, Plus, RefreshCw, Search, Shuffle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { memoryApi } from "../lib/memory";
import {
  buildMemoryGraph, computeRadialLayout, filterMemoryGraph, graphNeighbors, graphNodeRadius, loadMemoryGraph, stepForceLayout,
  type GraphNodeKind, type MemoryGraph, type MemoryGraphEdge, type MemoryGraphNode, type PositionedNode,
} from "../lib/memoryGraph";
import { cn } from "../utils";
import { SkillMarkdown } from "./SkillMarkdown";

const typeFilters = [
  { key: "memory", kinds: ["memory"] },
  { key: "resource", kinds: ["resource"] },
  { key: "entity", kinds: ["entity", "project"] },
  { key: "skill", kinds: ["skill"] },
] as const;
const colors: Record<GraphNodeKind, string> = {
  root: "text-accent", memory: "text-emerald-500", resource: "text-sky-500", entity: "text-amber-500",
  project: "text-amber-600 dark:text-amber-400", skill: "text-violet-500", folder: "text-muted",
};
const edgeColors = { hierarchy: "text-muted", relation: "text-accent", project: "text-amber-500", topic: "text-sky-500" };
const relationLabels = new Map([
  ["contains_session", "memory.graphRelation.containsSession"], ["recorded_by", "memory.graphRelation.recordedBy"],
  ["relates_to", "memory.graphRelation.relatesTo"], ["shares_topic", "memory.graphRelation.sharesTopic"],
]);
const button = "app-toolbar-button app-toolbar-button-secondary disabled:opacity-50";
const pill = "inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-[11px]";
const GraphMarkdown = memo(SkillMarkdown);
const layouts = ["force", "radial"] as const;
type Layout = typeof layouts[number];
type Point = { x: number; y: number };
type Camera = Point & { scale: number };
type Viewport = { width: number; height: number };
type Gesture = { pointer: number; start: Point; origin: Point; node?: string; moved: boolean };
type GraphData = Awaited<ReturnType<typeof loadMemoryGraph>>;

const clampZoom = (scale: number) => Math.max(0.25, Math.min(2.8, scale));

function fitCamera(nodes: PositionedNode[], { width, height }: Viewport): Camera {
  if (!nodes.length) return { x: 0, y: 0, scale: 1 };
  const minX = Math.min(...nodes.map(({ x }) => x));
  const maxX = Math.max(...nodes.map(({ x }) => x));
  const minY = Math.min(...nodes.map(({ y }) => y));
  const maxY = Math.max(...nodes.map(({ y }) => y));
  const scale = clampZoom(Math.min(1.4, width / (maxX - minX + 180), height / (maxY - minY + 100)));
  return { x: -(minX + maxX) * scale / 2, y: -(minY + maxY) * scale / 2, scale };
}

function dot(kind: GraphNodeKind) {
  return <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full bg-current", colors[kind])} />;
}

export function MemoryGraphView({ revision = 0, onOpenInExplorer }: {
  revision?: number;
  onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; data?: GraphData }>();
  const key = revision + ":" + reload;
  useEffect(() => {
    let active = true;
    void loadMemoryGraph().then(
      (data) => { if (active) setLoaded({ key, data }); },
      () => { if (active) setLoaded({ key }); },
    );
    return () => { active = false; };
  }, [key]);
  const data = loaded?.key === key ? loaded.data : undefined;
  const graph = useMemo(() => data && buildMemoryGraph(data), [data]);
  const refresh = () => setReload((value) => value + 1);
  if (data && graph?.nodes.length) {
    return <GraphWorkspace key={key} data={data} fullGraph={graph} onRefresh={refresh} onOpenInExplorer={onOpenInExplorer} />;
  }
  return <section className="app-panel flex min-h-[560px] items-center justify-center p-6">
    <div className="flex flex-col items-center gap-3 text-center">
      <p role={loaded?.key === key && !data ? "alert" : "status"} className="text-[13px] text-muted">
        {t(loaded?.key !== key ? "memory.graphLoading" : data ? "memory.graphEmpty" : "memory.graphLoadFailed")}
      </p>
      {loaded?.key === key && <button className={button} onClick={refresh}><RefreshCw size={14} />{t("memory.graphRefresh")}</button>}
    </div>
  </section>;
}

function GraphWorkspace({ data, fullGraph, onRefresh, onOpenInExplorer }: {
  data: GraphData; fullGraph: MemoryGraph; onRefresh: () => void;
  onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [excluded, setExcluded] = useState<GraphNodeKind[]>([]);
  const [layout, setLayout] = useState<Layout>("force");
  const [hideFolders, setHideFolders] = useState(() => fullGraph.edges.some(({ kind }) => kind !== "hierarchy"));
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [selected, setSelected] = useState("");
  const graph = useMemo(() => hideFolders ? buildMemoryGraph({ ...data, hideFolders: true }) : fullGraph, [data, fullGraph, hideFolders]);
  const kinds = useMemo(() => new Set<GraphNodeKind>((Object.keys(colors) as GraphNodeKind[])
    .filter((kind) => !excluded.includes(kind))), [excluded]);
  const filtered = useMemo(() => filterMemoryGraph(graph, query, kinds), [graph, query, kinds]);
  const counts = useMemo(() => {
    const counts = new Map<GraphNodeKind, number>();
    for (const { kind } of graph.nodes) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return counts;
  }, [graph]);

  return <section className="app-panel min-w-0 overflow-hidden" aria-label={t("memory.graph")}>
    <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle p-3">
      <label className="flex min-w-44 flex-1 items-center gap-2">
        <Search size={16} className="shrink-0 text-muted" aria-hidden="true" />
        <input className="app-input w-full min-w-0" aria-label={t("memory.graphSearch")} placeholder={t("memory.graphSearch")}
          value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-1.5">
        {typeFilters.map(({ key, kinds }) => {
          const active = !excluded.includes(key);
          return <button key={key} aria-pressed={active} className={cn(pill, "hover:bg-surface-hover", active ? "text-primary" : "text-muted opacity-60")}
            onClick={() => setExcluded((values) => active ? [...values, ...kinds] : values.filter((value) => !kinds.some((kind) => kind === value)))}>
            {dot(key)}{t("memory.graphKind." + (key === "entity" ? "entities" : key))}
            <span className="tabular-nums text-muted">{kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0)}</span>
          </button>;
        })}
      </div>
      <div className="app-segmented w-fit">
        {layouts.map((mode) => <button key={mode} aria-pressed={mode === layout}
          className={cn("app-segmented-button", mode === layout && "app-segmented-button-active")}
          onClick={() => setLayout(mode)}>{t("memory.graphLayout." + mode)}</button>)}
      </div>
      <button className={cn(pill, "hover:bg-surface-hover", hideFolders && "border-accent text-accent")} aria-pressed={hideFolders}
        onClick={() => setHideFolders((value) => !value)}>{t("memory.graphHideFolders")}</button>
    </div>
    {(data.limited || data.failures > 0) && <div role="status" className="border-b border-border-subtle px-3 py-2 text-[12px] text-muted">
      {data.limited && <p>{t("memory.graphLimited")}</p>}
      {data.failures > 0 && <p>{t("memory.graphPartial")}</p>}
    </div>}
    <GraphCanvas key={layout + ":" + hideFolders + ":" + layoutVersion} graph={graph} filtered={filtered} layout={layout}
      selected={selected} onSelect={setSelected} onRefresh={onRefresh} onRelayout={() => setLayoutVersion((value) => value + 1)}
      onReveal={() => { setQuery(""); setExcluded([]); }} onOpenInExplorer={onOpenInExplorer} />
  </section>;
}

function GraphCanvas({ graph, filtered, layout, selected, onSelect, onRefresh, onRelayout, onReveal, onOpenInExplorer }: {
  graph: MemoryGraph; filtered: ReturnType<typeof filterMemoryGraph>; layout: Layout; selected: string;
  onSelect: (id: string) => void; onRefresh: () => void; onRelayout: () => void; onReveal: () => void;
  onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const svg = useRef<SVGSVGElement>(null);
  const id = useId();
  const [viewport, setViewport] = useState<Viewport>({ width: 960, height: 560 });
  const [nodes, setNodes] = useState(() => computeRadialLayout(graph.nodes, graph.edges, 0, 0));
  const points = useRef(nodes);
  const heat = useRef(0);
  const animation = useRef<number | undefined>(undefined);
  const gesture = useRef<Gesture>(null);
  const [camera, setCamera] = useState(() => fitCamera(nodes, viewport));
  const [cameraMoving, setCameraMoving] = useState(false);
  const [hovered, setHovered] = useState("");
  const [grabbing, setGrabbing] = useState(false);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const visibleIds = useMemo(() => new Set(filtered.nodes.map(({ id }) => id)), [filtered.nodes]);
  const selectedId = visibleIds.has(selected) ? selected : undefined;
  const selectedNode = selectedId ? byId.get(selectedId) : undefined;
  const focus = hovered && visibleIds.has(hovered) ? hovered : selectedNode?.id;
  const neighbors = useMemo(() => graphNeighbors(graph.edges, new Set(focus ? [focus] : [])), [graph.edges, focus]);
  const attached = useMemo(() => selectedId ? graph.edges.filter(({ source, target }) => source === selectedId || target === selectedId) : [],
    [graph.edges, selectedId]);

  useEffect(() => {
    const element = svg.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let first = true;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (width <= 0 || height <= 0) return;
      const size = { width, height };
      setViewport(size);
      if (first) setCamera(fitCamera(points.current, size));
      first = false;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function setPositions(next: PositionedNode[]) {
    points.current = next;
    setNodes(next);
  }

  const simulate = useMemo(() => {
    const tick = () => {
      const steps = graph.nodes.length > 400 ? 2 : 1;
      let current = points.current;
      for (let step = 0; step < steps; step++) {
        current = stepForceLayout(current, graph.edges, 0, 0, heat.current);
        heat.current *= 0.975;
      }
      setPositions(current);
      animation.current = heat.current > 0.011 ? requestAnimationFrame(tick) : undefined;
    };
    return (alpha: number) => {
      if (layout !== "force") return;
      heat.current = Math.max(heat.current, alpha);
      animation.current ??= requestAnimationFrame(tick);
    };
  }, [graph, layout]);

  useEffect(() => {
    simulate(1);
    return () => {
      if (animation.current !== undefined) cancelAnimationFrame(animation.current);
      animation.current = undefined;
    };
  }, [simulate]);

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ((event.clientX - rect.left) / rect.width - 0.5) * viewport.width;
      const y = ((event.clientY - rect.top) / rect.height - 0.5) * viewport.height;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.height : 1);
      setCameraMoving(false);
      setCamera((current) => zoomAt(current, Math.exp(-delta * 0.0015), { x, y }));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [viewport]);

  function pointer(event: ReactPointerEvent): Point {
    const rect = svg.current?.getBoundingClientRect();
    return {
      x: rect?.width ? ((event.clientX - rect.left) / rect.width - 0.5) * viewport.width : event.clientX,
      y: rect?.height ? ((event.clientY - rect.top) / rect.height - 0.5) * viewport.height : event.clientY,
    };
  }
  function begin(event: ReactPointerEvent, node?: PositionedNode) {
    if (event.button !== 0 || gesture.current) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setCameraMoving(false);
    gesture.current = { pointer: event.pointerId, start: pointer(event), origin: node ?? camera, node: node?.id, moved: false };
  }
  function move(event: ReactPointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    const point = pointer(event);
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) setGrabbing(true);
    drag.moved = true;
    if (drag.node) {
      const x = drag.origin.x + dx / camera.scale;
      const y = drag.origin.y + dy / camera.scale;
      setPositions(points.current.map((node) => node.id === drag.node ? { ...node, x, y, fx: x, fy: y, vx: 0, vy: 0 } : node));
      simulate(0.22);
    } else {
      setCamera((current) => ({ ...current, x: drag.origin.x + dx, y: drag.origin.y + dy }));
    }
  }
  function end(event: ReactPointerEvent) {
    const drag = gesture.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    gesture.current = null;
    setGrabbing(false);
    if (drag.moved && drag.node) releaseNode(drag.node);
    if (!drag.moved && event.type === "pointerup") onSelect(drag.node ?? "");
  }
  function releaseNode(id: string) {
    setPositions(points.current.map((node) => node.id === id ? { ...node, fx: undefined, fy: undefined } : node));
    simulate(0.22);
  }
  function jump(id: string) {
    const node = byId.get(id);
    if (!node) return;
    if (!visibleIds.has(id)) onReveal();
    onSelect(id);
    setHovered("");
    setCameraMoving(true);
    const scale = Math.max(0.9, camera.scale);
    setCamera({ x: -node.x * scale, y: -node.y * scale, scale });
  }
  const zoom = (factor: number) => {
    setCameraMoving(true);
    setCamera((current) => zoomAt(current, factor, { x: 0, y: 0 }));
  };
  const fit = () => {
    setCameraMoving(true);
    setCamera(fitCamera(nodes.filter(({ id }) => visibleIds.has(id)), viewport));
  };
  const names = (node: MemoryGraphNode) => node.kind === "root" ? t(node.label) : node.label;
  return <div className="flex min-w-0 flex-col lg:flex-row">
    <div className="relative h-[calc(100vh-270px)] min-h-[560px] min-w-0 flex-1 bg-background">
      <div className="absolute right-3 top-3 z-10 flex flex-wrap items-center gap-1 rounded-lg border border-border-subtle bg-surface p-1 shadow-card">
        <IconButton icon={Minus} label={t("memory.graphZoomOut")} onClick={() => zoom(1 / 1.25)} disabled={camera.scale <= 0.25} />
        <span className="min-w-10 text-center text-[11px] tabular-nums text-muted">{Math.round(camera.scale * 100)}%</span>
        <IconButton icon={Plus} label={t("memory.graphZoomIn")} onClick={() => zoom(1.25)} disabled={camera.scale >= 2.8} />
        <IconButton icon={Maximize2} label={t("memory.graphFit")} onClick={fit} />
        <IconButton icon={Shuffle} label={t("memory.graphRelayout")} onClick={onRelayout} />
        <IconButton icon={RefreshCw} label={t("memory.graphRefresh")} onClick={onRefresh} />
      </div>
      <svg ref={svg} viewBox={"0 0 " + viewport.width + " " + viewport.height} aria-label={t("memory.graphCanvas")}
        className={cn("h-full w-full touch-none select-none", grabbing ? "cursor-grabbing" : "cursor-grab")}
        onPointerDown={(event) => begin(event)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
        <defs>
          <pattern id={id + "-grid"} width="20" height="20" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" fill="var(--color-border-subtle)" />
          </pattern>
          {(["relation", "project", "topic"] as const).map((kind) =>
            <marker key={kind} id={id + "-" + kind} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 0 L 8 4 L 0 8 Z" fill="currentColor" className={edgeColors[kind]} />
            </marker>)}
        </defs>
        <rect width="100%" height="100%" fill={"url(#" + id + "-grid)"} />
        <g className={cn(cameraMoving && "motion-safe:transition-transform motion-safe:duration-300")}
          style={{ transform: "translate(" + (viewport.width / 2 + camera.x) + "px, " + (viewport.height / 2 + camera.y) + "px) scale(" + camera.scale + ")" }}>
          <g aria-hidden="true" pointerEvents="none">
            {filtered.edges.map((edge) => {
              const source = byId.get(edge.source)!;
              const target = byId.get(edge.target)!;
              const dx = target.x - source.x;
              const dy = target.y - source.y;
              const distance = Math.hypot(dx, dy) || 1;
              const radius = Math.min(distance * 0.48, graphNodeRadius(target) + 2);
              const lit = focus === edge.source || focus === edge.target;
              return <line key={edge.id} x1={source.x} y1={source.y} x2={target.x - dx * radius / distance} y2={target.y - dy * radius / distance}
                stroke="currentColor" strokeWidth={lit ? 2 : edge.kind === "hierarchy" ? 1 : 1.4}
                opacity={focus ? lit ? 0.92 : 0.1 : edge.kind === "hierarchy" ? 0.32 : 0.62}
                className={cn(edgeColors[edge.kind], "transition-opacity")}
                markerEnd={edge.kind === "hierarchy" ? undefined : "url(#" + id + "-" + edge.kind + ")"} />;
            })}
          </g>
          {nodes.filter(({ id }) => visibleIds.has(id)).map((node) => {
            const active = node.id === selected || node.id === hovered;
            const nearby = neighbors.has(node.id);
            const radius = graphNodeRadius(node);
            const name = names(node);
            const showLabel = active || nearby || node.degree >= 4 || filtered.matches.has(node.id) ||
              ["root", "entity", "project"].includes(node.kind) || camera.scale >= 0.65;
            return <g key={node.id} role="button" tabIndex={0} aria-label={name} aria-pressed={node.id === selected}
              transform={"translate(" + node.x + " " + node.y + ")"} className={cn("cursor-pointer transition-opacity", colors[node.kind])}
              opacity={focus && !active && !nearby ? 0.28 : 1}
              onPointerDown={(event) => begin(event, node)}
              onPointerEnter={() => setHovered(node.id)} onPointerLeave={() => setHovered("")}
              onClick={(event) => { if (event.detail === 0) onSelect(node.id); }}
              onDoubleClick={() => releaseNode(node.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  jump(node.id);
                }
              }}>
              <title>{name}</title>
              <circle r={radius + 6} fill="currentColor" className="transition-opacity" opacity={active ? 0.22 : 0} />
              <circle r={radius} fill="currentColor" stroke="var(--color-surface)" strokeWidth={2} />
              {showLabel && <text y={radius + 15} textAnchor="middle" fontSize={11} fontWeight={active || node.kind === "root" ? 700 : 500}
                fill="var(--color-text-primary)" stroke="var(--color-bg)" strokeWidth={3} paintOrder="stroke" pointerEvents="none">
                {Array.from(name).length > 24 ? Array.from(name).slice(0, 22).join("") + "…" : name}
              </text>}
            </g>;
          })}
        </g>
      </svg>
      {!filtered.nodes.length && <p role="status" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-[13px] text-muted">{t("memory.graphNoMatches")}</p>}
      <div className="pointer-events-none absolute bottom-3 left-3 right-3 flex flex-wrap gap-2">
        <div className={cn(pill, "flex-wrap text-muted")}>
          {typeFilters.map(({ key }) => <span key={key} className="inline-flex items-center gap-1">{dot(key)}{t("memory.graphKind." + (key === "entity" ? "entities" : key))}</span>)}
        </div>
        <span className={cn(pill, "tabular-nums text-muted")}>{t("memory.graphStats", { nodes: filtered.nodes.length, edges: filtered.edges.length })}</span>
      </div>
    </div>
    {selectedNode && <GraphInspector key={selectedNode.id} node={selectedNode} nodes={byId} edges={attached} onJump={jump}
      onClose={() => onSelect("")} onOpenInExplorer={onOpenInExplorer} />}
  </div>;
}

function zoomAt(current: Camera, factor: number, point: Point): Camera {
  const scale = clampZoom(current.scale * factor);
  const ratio = scale / current.scale;
  return { scale, x: point.x - (point.x - current.x) * ratio, y: point.y - (point.y - current.y) * ratio };
}

function IconButton({ icon: Icon, label, onClick, disabled }: {
  icon: typeof Plus; label: string; onClick: () => void; disabled?: boolean;
}) {
  return <button type="button" className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-surface-hover hover:text-primary disabled:opacity-40"
    title={label} aria-label={label} onClick={onClick} disabled={disabled}><Icon size={15} aria-hidden="true" /></button>;
}

function GraphInspector({ node, nodes, edges, onJump, onClose, onOpenInExplorer }: {
  node: MemoryGraphNode; nodes: Map<string, PositionedNode>; edges: MemoryGraphEdge[];
  onJump: (id: string) => void; onClose: () => void; onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const [document, setDocument] = useState<{ text: string } | { error: true }>();
  const uri = node.uri;
  const name = (entry: MemoryGraphNode) => entry.kind === "root" ? t(entry.label) : entry.label;
  useEffect(() => {
    if (!uri || node.isDir) return;
    let active = true;
    void memoryApi<string>("/content/read?uri=" + encodeURIComponent(uri)).then(
      ({ result }) => { if (active) setDocument(typeof result === "string" ? { text: result } : { error: true }); },
      () => { if (active) setDocument({ error: true }); },
    );
    return () => { active = false; };
  }, [uri, node.isDir]);
  const groups = new Map<string, Set<string>>();
  for (const { source, target, kind, label } of edges) {
    const outgoing = source === node.id;
    const localized = label && relationLabels.get(label);
    const relation = localized ? t(localized) : label || t("memory.graphEdge." + kind);
    const title = t(outgoing ? "memory.graphOutgoing" : "memory.graphIncoming", { relation });
    const neighbors = groups.get(title) ?? new Set<string>();
    neighbors.add(outgoing ? target : source);
    groups.set(title, neighbors);
  }
  async function copyUri() {
    if (!uri) return;
    try {
      await writeText(uri);
      toast.success(t("memory.graphCopied"));
    } catch {
      toast.error(t("memory.graphCopyFailed"));
    }
  }
  return <aside aria-label={t("memory.graphInspector")}
    className="w-full shrink-0 space-y-4 overflow-auto border-t border-border-subtle bg-surface p-4 lg:h-[calc(100vh-270px)] lg:min-h-[560px] lg:w-[360px] lg:border-l lg:border-t-0">
    <header className="space-y-2">
      <div className="flex items-start justify-between gap-2">
        <h2 className="break-words text-[17px] font-semibold leading-tight">{name(node)}</h2>
        <IconButton icon={X} label={t("memory.graphCloseInspector")} onClick={onClose} />
      </div>
      <span className={cn(pill, "text-muted")}>{dot(node.kind)}{t("memory.graphKind." + node.kind)}</span>
    </header>
    {uri && <div className="space-y-2 rounded-lg border border-border-subtle bg-background p-2">
      <div className="flex items-center justify-between gap-1">
        <span className="break-all font-mono text-[11px] text-muted">{uri}</span>
        <IconButton icon={Copy} label={t("memory.graphCopyUri")} onClick={() => void copyUri()} />
      </div>
      {onOpenInExplorer && <button className="app-button-sm" onClick={() => onOpenInExplorer(uri, Boolean(node.isDir))}>
        <ExternalLink size={13} />{t("memory.graphOpenExplorer")}
      </button>}
    </div>}
    {(node.abstract || node.summary) && <section>
      <h3 className="mb-1 text-[13px] font-semibold">{t("memory.graphSummary")}</h3>
      <p className="whitespace-pre-wrap break-words text-[12px] leading-5 text-muted">{node.abstract || node.summary}</p>
    </section>}
    <section className="space-y-2 border-t border-border-subtle pt-3">
      <h3 className="text-[13px] font-semibold">{t("memory.graphConnections")}</h3>
      {!groups.size && <p className="text-[12px] text-muted">{t("memory.graphNoConnections")}</p>}
      {[...groups].map(([label, ids]) => <div key={label} className="space-y-1">
        <p className="break-words text-[11px] text-muted">{label}</p>
        <div className="flex flex-wrap gap-1">
          {[...ids].map((id) => {
            const neighbor = nodes.get(id);
            return neighbor && <button key={id} className={cn(pill, "max-w-full hover:bg-surface-hover")} onClick={() => onJump(id)}>
              {dot(neighbor.kind)}<span className="break-all">{name(neighbor)}</span>
            </button>;
          })}
        </div>
      </div>)}
    </section>
    {uri && !node.isDir && <section className="min-w-0 border-t border-border-subtle pt-3">
      <h3 className="mb-2 text-[13px] font-semibold">{t("memory.graphDocument")}</h3>
      {document && "text" in document
        ? <GraphMarkdown className="break-words" content={document.text || t("memory.emptyContent")} />
        : <p role={document ? "alert" : "status"} className="text-[12px] text-muted">{t(document ? "memory.graphDocumentFailed" : "memory.loading")}</p>}
    </section>}
  </aside>;
}
