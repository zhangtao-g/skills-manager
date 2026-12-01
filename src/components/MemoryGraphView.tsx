import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, Maximize2, Minus, Plus, RefreshCw, Search, Shuffle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { agentLabel } from "../lib/agentSources";
import { memoryApi, normalizeMemoryUri } from "../lib/memory";
import {
  buildMemoryGraph, collapseMemoryGraph, filterMemoryGraph, loadMemoryGraph,
  type GraphNodeKind, type MemoryGraph, type MemoryGraphCluster, type MemoryGraphEdge, type MemoryGraphNode, type PositionedNode,
} from "../lib/memoryGraph";
import {
  createMemoryGraphCanvas, crystalSwatch, crystalTerritorySwatch, graphBackdrop, graphSwatch, MAX_GRAPH_ZOOM, MIN_GRAPH_ZOOM,
  type GraphPoint,
} from "../lib/memoryGraphCanvas";
import { cn } from "../utils";
import { SourceAgentBadges, SourceAgentFilter } from "./MemoryAgentSources";
import { SkillMarkdown } from "./SkillMarkdown";

const ledgerKinds = ["crystal", "project", "agent", "entity", "memory", "resource"] as const;
const ledgerTabs = ["all", ...ledgerKinds] as const;
const nodeKinds = [...ledgerKinds, "root", "folder"] as const;
type NodeFilter = typeof ledgerTabs[number];
const layouts = ["force", "radial"] as const;
type Layout = typeof layouts[number];
type CanvasScene = ReturnType<typeof createMemoryGraphCanvas>;
type Gesture = { pointer: number; start: GraphPoint; origin: GraphPoint; node?: PositionedNode; moved: boolean };
type LoadedGraph = { key: string; data?: { graph: MemoryGraph; limited: boolean; failures: number; documents: Map<string, string> } };

const DOCUMENT_CACHE_LIMIT = 20;
const LEDGER_PAGE_SIZE = 32;
const button = "app-toolbar-button app-toolbar-button-secondary disabled:opacity-50";
const pill = "inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-2.5 py-1 text-[11px]";
const overlay = "rounded-xl border border-border-subtle bg-[color-mix(in_srgb,var(--color-surface)_92%,transparent)] shadow-card backdrop-blur-sm";
const GraphMarkdown = memo(SkillMarkdown);
const relationLabels = new Map([
  ["contains_session", "memory.graphRelation.containsSession"], ["recorded_by", "memory.graphRelation.recordedBy"],
  ["relates_to", "memory.graphRelation.relatesTo"], ["shares_topic", "memory.graphRelation.sharesTopic"],
  ["crystallizes", "memory.graphRelation.crystallizes"],
]);

function dot(node: Pick<MemoryGraphNode, "kind">, palette?: string) {
  const size = node.kind === "crystal" ? "h-3 w-3" : ["project", "agent", "entity", "root"].includes(node.kind) ? "h-2.5 w-2.5" : "h-1.5 w-1.5";
  return <span aria-hidden="true" className={cn(size, "shrink-0 rounded-full")}
    style={{ backgroundColor: node.kind === "crystal" ? crystalSwatch : graphSwatch(palette) }} />;
}

function NodeBadge({ node, cluster }: { node: MemoryGraphNode; cluster?: MemoryGraphCluster }) {
  const { t } = useTranslation();
  return <span className={cn(pill, "text-muted")}>
    {dot(node, cluster?.palette)}
    {node.kind === "crystal"
      ? <>{t("memory.graphCrystalLevel", { level: node.level ?? 1 })} · {t("memory.graphEvidence", { count: node.evidenceCount ?? 0 })}</>
      : t("memory.graphKind." + node.kind)}
  </span>;
}

export function MemoryGraphView({ revision = 0, onOpenInExplorer }: {
  revision?: number;
  onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<LoadedGraph>();
  const key = revision + ":" + reload;
  useEffect(() => {
    let active = true;
    void loadMemoryGraph().then((data) => {
      if (active) setLoaded({ key, data: {
        graph: buildMemoryGraph(data), limited: data.limited, failures: data.failures, documents: new Map(),
      } });
    }).catch(() => { if (active) setLoaded({ key }); });
    return () => { active = false; };
  }, [key]);
  const data = loaded?.key === key ? loaded.data : undefined;
  const refresh = () => setReload((value) => value + 1);
  if (data?.graph.nodes.length) {
    return <GraphWorkspace key={key} fullGraph={data.graph} limited={data.limited} failures={data.failures}
      documents={data.documents} onRefresh={refresh} onOpenInExplorer={onOpenInExplorer} />;
  }
  return <section className="app-panel flex min-h-[400px] min-w-0 flex-1 items-center justify-center p-6">
    <div className="flex flex-col items-center gap-3 text-center">
      <p role={loaded?.key === key && !data ? "alert" : "status"} className="text-[13px] text-muted">
        {t(loaded?.key !== key ? "memory.graphLoading" : data ? "memory.graphEmpty" : "memory.graphLoadFailed")}
      </p>
      {loaded?.key === key && <button className={button} onClick={refresh}><RefreshCw size={14} />{t("memory.graphRefresh")}</button>}
    </div>
  </section>;
}

function GraphWorkspace({ fullGraph, limited, failures = 0, documents, onRefresh, onOpenInExplorer }: {
  fullGraph: MemoryGraph; limited?: boolean; failures?: number; documents: Map<string, string>; onRefresh: () => void;
  onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<CanvasScene>(null);
  const gesture = useRef<Gesture>(null);
  const hoverTimer = useRef<number>(undefined);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<NodeFilter>("all");
  const [agentFilter, setAgentFilter] = useState("");
  const [layout, setLayout] = useState<Layout>("force");
  const [hideFolders, setHideFolders] = useState(() => fullGraph.edges.some(({ kind }) => kind !== "hierarchy"));
  const [showCrystalMask, setShowCrystalMask] = useState(true);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [selected, setSelected] = useState("");
  const [hovered, setHovered] = useState("");
  const [percent, setPercent] = useState(100);
  const [grabbing, setGrabbing] = useState(false);

  const graph = useMemo(() => hideFolders ? collapseMemoryGraph(fullGraph) : fullGraph, [fullGraph, hideFolders]);
  const byId = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph]);
  const clusterById = useMemo(() => new Map(graph.clusters.map((cluster) => [cluster.id, cluster])), [graph]);
  const agentLabels = useMemo(() => new Map(Object.entries(fullGraph.agentLabels ?? {})), [fullGraph]);
  const agentOptions = useMemo(() => {
    const options = new Map<string, string>();
    for (const { sourceAgents } of fullGraph.nodes) {
      for (const slug of sourceAgents ?? []) options.set(slug, agentLabel(slug, agentLabels));
    }
    return options;
  }, [fullGraph, agentLabels]);
  const kinds = useMemo(() => new Set<GraphNodeKind>(kind === "all" ? nodeKinds : [kind]), [kind]);
  const filtered = useMemo(() => filterMemoryGraph(graph, query, kinds, agentFilter), [graph, query, kinds, agentFilter]);
  const visibleIds = useMemo(() => new Set(filtered.nodes.map(({ id }) => id)), [filtered]);
  const activeClusters = useMemo(() => {
    const ids = new Set(filtered.nodes.map(({ cluster }) => cluster));
    return graph.clusters.filter(({ id, count }) => count > 0 && ids.has(id));
  }, [filtered, graph]);
  const names = useMemo(() => new Map(graph.nodes.map(({ id, kind, label }) => [id, kind === "root" ? t(label) : label])), [graph, t]);
  const clusterLabels = useMemo(() => new Map(graph.clusters.map(({ id, label, count }) => [id, t("memory.graphClusterPill", { label, count })])), [graph, t]);
  const focus = useMemo(() => new Set([hovered, selected].filter((id) => visibleIds.has(id))), [hovered, selected, visibleIds]);
  const selectedNode = focus.has(selected) ? byId.get(selected) : undefined;
  const popover = focus.has(hovered) ? byId.get(hovered) : selectedNode;
  const attached = useMemo(() => selectedNode
    ? graph.edges.filter(({ source, target }) => source === selectedNode.id || target === selectedNode.id)
    : [], [graph, selectedNode]);
  const ranked = useMemo(() => [...graph.nodes].sort((a, b) =>
    Number(b.kind === "crystal") - Number(a.kind === "crystal") ||
    (b.level ?? 0) - (a.level ?? 0) || (b.evidenceCount ?? 0) - (a.evidenceCount ?? 0) || b.degree - a.degree ||
    a.label.localeCompare(b.label) || a.id.localeCompare(b.id)), [graph]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const renderer = createMemoryGraphCanvas(element, graph, layout === "force", setPercent);
    scene.current = renderer;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      renderer.zoom(Math.exp(-delta * 0.0015), renderer.point(event.clientX, event.clientY));
    };
    let resolution: MediaQueryList | undefined;
    const resize = () => {
      renderer.resize();
      resolution?.removeEventListener("change", resize);
      resolution = window.matchMedia?.("(resolution: " + window.devicePixelRatio + "dppx)");
      resolution?.addEventListener("change", resize);
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
    const theme = new MutationObserver(() => renderer.themeChanged());
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    observer?.observe(element);
    window.addEventListener("resize", resize);
    element.addEventListener("wheel", wheel, { passive: false });
    resize();
    return () => {
      element.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", resize);
      resolution?.removeEventListener("change", resize);
      observer?.disconnect();
      theme.disconnect();
      window.clearTimeout(hoverTimer.current);
      gesture.current = null;
      scene.current = null;
      renderer.dispose();
    };
  }, [graph, layout, layoutVersion]);

  useEffect(() => {
    scene.current?.setScene(filtered, focus, names, clusterLabels, showCrystalMask);
  }, [filtered, focus, names, clusterLabels, showCrystalMask, layout, layoutVersion]);

  function jump(id: string) {
    if (!visibleIds.has(id)) {
      setQuery("");
      setKind("all");
    }
    setSelected(id);
    scene.current?.jump(id);
  }

  function keepHover() { window.clearTimeout(hoverTimer.current); }
  function clearHoverSoon() {
    keepHover();
    hoverTimer.current = window.setTimeout(() => setHovered(""), 240);
  }

  function begin(event: ReactPointerEvent<HTMLCanvasElement>) {
    const renderer = scene.current;
    if (!renderer || event.button !== 0 || gesture.current) return;
    const start = renderer.point(event.clientX, event.clientY);
    const node = renderer.hit(start);
    renderer.stopCamera();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = { pointer: event.pointerId, start, origin: { ...(node ?? renderer.camera) }, node, moved: false };
  }
  function move(event: ReactPointerEvent<HTMLCanvasElement>) {
    const renderer = scene.current;
    if (!renderer) return;
    const current = gesture.current;
    const position = renderer.point(event.clientX, event.clientY);
    if (!current) {
      const node = renderer.hit(position);
      if (node) {
        keepHover();
        setHovered(node.id);
      } else clearHoverSoon();
      return;
    }
    if (current.pointer !== event.pointerId) return;
    const x = position.x - current.start.x;
    const y = position.y - current.start.y;
    if (!current.moved && Math.hypot(x, y) < 4) return;
    if (!current.moved) {
      current.moved = true;
      setGrabbing(true);
      keepHover();
      setHovered("");
    }
    if (current.node) {
      const scale = renderer.camera.scale;
      renderer.drag(current.node, current.origin.x + x / scale, current.origin.y + y / scale);
    } else renderer.pan(current.origin.x + x, current.origin.y + y);
  }
  function end(event: ReactPointerEvent<HTMLCanvasElement>) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    gesture.current = null;
    if (current.moved) {
      setGrabbing(false);
      if (current.node) scene.current?.finishDrag();
    } else if (event.type === "pointerup") {
      setSelected(current.node?.id ?? "");
    }
  }

  const popoverCluster = popover?.cluster ? clusterById.get(popover.cluster) : undefined;
  const summary = popover?.summary || popover?.abstract;
  return <section className="app-panel flex min-h-min min-w-0 flex-1 flex-col overflow-hidden" aria-label={t("memory.graph")}>
    {(limited || failures > 0) && <div role="status" className="shrink-0 border-b border-border-subtle px-3 py-2 text-[12px] text-muted">
      {limited && <p>{t("memory.graphLimited")}</p>}
      {failures > 0 && <p>{t("memory.graphPartial")}</p>}
    </div>}
    <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:min-h-[400px] lg:flex-row">
      <div className="relative isolate min-h-[360px] min-w-0 flex-1 overflow-hidden bg-background"
        style={{ backgroundImage: graphBackdrop, backgroundSize: "100% 100%, 18px 18px" }}>
        <canvas ref={canvas} role="img" aria-label={t("memory.graphCanvas")}
          className={cn("absolute inset-0 h-full w-full touch-none select-none", grabbing ? "cursor-grabbing" : "cursor-grab")}
          onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
          onLostPointerCapture={end} onPointerLeave={clearHoverSoon}
          onDoubleClick={(event) => {
            const renderer = scene.current;
            const node = renderer?.hit(renderer.point(event.clientX, event.clientY));
            if (node) renderer?.release(node);
          }} />
        <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap items-start justify-between gap-2">
          <div className={cn(overlay, "pointer-events-auto w-full max-w-[316px] space-y-2 p-2.5")}>
            <label className="flex items-center gap-2 rounded-lg border border-border-subtle bg-background px-2.5 py-1.5 focus-within:border-accent">
              <Search size={15} className="shrink-0 text-muted" aria-hidden="true" />
              <input type="search" className="min-w-0 flex-1 bg-transparent text-[13px] text-primary outline-none placeholder:text-muted"
                aria-label={t("memory.graphSearch")} placeholder={t("memory.graphSearch")} value={query}
                onChange={(event) => setQuery(event.target.value)} />
            </label>
            <div className="flex flex-wrap gap-1" role="group" aria-label={t("memory.graphFilters")}>
              {ledgerTabs.map((value) => <button key={value} type="button" aria-pressed={kind === value}
                className={cn(pill, "px-2 py-0.5 hover:bg-surface-hover", kind === value ? "border-border bg-surface-hover font-medium text-primary" : "text-muted")}
                onClick={() => setKind(value)}>{t("memory.graphFilter." + value)}</button>)}
              <button type="button" aria-pressed={hideFolders}
                className={cn(pill, "px-2 py-0.5 text-muted hover:bg-surface-hover", hideFolders && "border-border bg-surface-hover text-primary")}
                onClick={() => setHideFolders((value) => !value)}>{t("memory.graphHideFolders")}</button>
              <button type="button" aria-pressed={showCrystalMask}
                className={cn(pill, "px-2 py-0.5 text-muted hover:bg-surface-hover", showCrystalMask && "border-border bg-surface-hover text-primary")}
                onClick={() => setShowCrystalMask((value) => !value)}>{t("memory.graphCrystalMask")}</button>
            </div>
            <SourceAgentFilter options={agentOptions} value={agentFilter} onChange={setAgentFilter} />
          </div>
          <div className={cn(overlay, "pointer-events-auto ml-auto flex flex-wrap items-center gap-0.5 p-1")}>
            <IconButton icon={Minus} label={t("memory.graphZoomOut")} onClick={() => scene.current?.zoom(0.8)}
              disabled={percent <= MIN_GRAPH_ZOOM * 100} />
            <span className="min-w-9 text-center text-[11px] tabular-nums text-muted">{percent}%</span>
            <IconButton icon={Plus} label={t("memory.graphZoomIn")} onClick={() => scene.current?.zoom(1.25)}
              disabled={percent >= MAX_GRAPH_ZOOM * 100} />
            <IconButton icon={Maximize2} label={t("memory.graphFit")} onClick={() => scene.current?.fit()} />
            <div className="flex items-center gap-0.5 border-l border-border-subtle pl-1" role="group" aria-label={t("memory.graphLayoutControl")}>
              {layouts.map((mode) => <button key={mode} type="button" aria-pressed={mode === layout}
                className={cn("rounded-md px-2 py-1 text-[11px] hover:bg-surface-hover",
                  mode === layout ? "bg-surface-hover font-semibold text-primary" : "text-muted")}
                onClick={() => setLayout(mode)}>{t("memory.graphLayout." + mode)}</button>)}
            </div>
            <IconButton icon={Shuffle} label={t("memory.graphRelayout")} onClick={() => setLayoutVersion((value) => value + 1)} />
            <IconButton icon={RefreshCw} label={t("memory.graphRefresh")} onClick={onRefresh} />
          </div>
        </div>
        {!filtered.nodes.length && <p role="status" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-[13px] text-muted">
          {t("memory.graphNoMatches")}</p>}
        <GraphLegend clusters={activeClusters} />
        {popover && <div className={cn(overlay, "absolute bottom-3 right-3 max-h-52 w-60 max-w-[calc(100%-7rem)] space-y-1.5 overflow-auto p-3")}
          onPointerEnter={keepHover} onPointerLeave={clearHoverSoon}>
          <p className="truncate text-[14px] font-semibold text-primary" title={names.get(popover.id)}>{names.get(popover.id)}</p>
          <div className="flex flex-wrap gap-1.5">
            <NodeBadge node={popover} cluster={popoverCluster} />
            <SourceAgentBadges agents={popover.sourceAgents} labels={agentLabels} showLabel />
          </div>
          {popoverCluster && <p className="truncate text-[11px] font-medium text-muted">{popoverCluster.label}</p>}
          {summary && <p className="line-clamp-2 break-words text-[12px] leading-5 text-muted">{summary}</p>}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className="app-button-sm" onClick={() => jump(popover.id)}>{t("memory.graphInspect")}</button>
            {popover.uri && onOpenInExplorer && <button type="button" className="app-button-sm"
              onClick={() => onOpenInExplorer(popover.uri!, Boolean(popover.isDir))}>
              <ExternalLink size={12} aria-hidden="true" />{t("memory.graphExplorerAction")}
            </button>}
          </div>
        </div>}
      </div>
      <aside aria-label={t("memory.graphLedger")} className="flex max-h-[420px] w-full min-w-0 shrink-0 flex-col overflow-hidden border-t border-border-subtle bg-surface lg:h-auto lg:max-h-none lg:min-h-0 lg:w-80 lg:contain-size lg:border-l lg:border-t-0 xl:w-[360px] 2xl:w-[400px]">
        <RankedLedger nodes={ranked} visibleIds={visibleIds} names={names} clusters={clusterById} agentLabels={agentLabels}
          selected={selectedNode?.id} onJump={jump} edgeCount={filtered.edges.length} clusterCount={activeClusters.length} />
        {selectedNode && <GraphInspector key={selectedNode.id} node={selectedNode} nodes={byId} edges={attached} documents={documents}
          cluster={clusterById.get(selectedNode.cluster ?? "")} agentLabels={agentLabels} onJump={jump}
          onClose={() => { keepHover(); setHovered(""); setSelected(""); }} onOpenInExplorer={onOpenInExplorer} />}
      </aside>
    </div>
  </section>;
}

function GraphLegend({ clusters }: { clusters: MemoryGraphCluster[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return <details className={cn(overlay, "absolute bottom-3 left-3 z-10 max-w-[calc(100%-1.5rem)] text-[11px] text-muted")}
    onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer px-3 py-1.5 font-medium text-primary">{t("memory.graphLegend")}</summary>
    {open && <div className="max-h-64 w-52 space-y-2 overflow-auto border-t border-border-subtle px-3 py-2">
      <section className="space-y-1">
        <h3 className="font-semibold text-primary">{t("memory.graphNodeTiers")}</h3>
        {([["crystal", "crystal"], ["project", "hub"], ["memory", "leaf"]] as const).map(([kind, label]) =>
          <p key={kind} className="flex items-center gap-2">{dot({ kind })}{t("memory.graphTier." + label)}</p>)}
        <p className="flex items-center gap-2">
          <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-full border border-dashed" style={crystalTerritorySwatch} />
          {t("memory.graphCrystalTerritory")}
        </p>
      </section>
      {clusters.length > 0 && <section className="space-y-1">
        <h3 className="font-semibold text-primary">{t("memory.graphClusters")}</h3>
        {clusters.map(({ id, label, palette }) => <p key={id} className="flex items-center gap-2">
          <span aria-hidden="true" className="h-2 w-4 shrink-0 rounded-full opacity-60" style={{ backgroundColor: graphSwatch(palette) }} />
          <span className="truncate" title={label}>{label}</span>
        </p>)}
      </section>}
      <section className="space-y-1">
        <h3 className="font-semibold text-primary">{t("memory.graphRelations")}</h3>
        <p className="flex items-center gap-2"><span aria-hidden="true" className="h-px w-4 bg-current opacity-60" />{t("memory.graphEdge.relation")}</p>
        <p className="flex items-center gap-2"><span aria-hidden="true" className="h-px w-4" style={{ backgroundColor: crystalSwatch }} />
          {t("memory.graphRelation.crystallizes")}</p>
      </section>
    </div>}
  </details>;
}

function RankedLedger({ nodes, visibleIds, names, clusters, agentLabels, selected, onJump, edgeCount, clusterCount }: {
  nodes: MemoryGraphNode[]; visibleIds: ReadonlySet<string>; names: ReadonlyMap<string, string>;
  agentLabels: ReadonlyMap<string, string>;
  clusters: ReadonlyMap<string, MemoryGraphCluster>; selected?: string; onJump: (id: string) => void;
  edgeCount: number; clusterCount: number;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<NodeFilter>("all");
  const [page, setPage] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const groups = useMemo(() => {
    const grouped: Record<NodeFilter, MemoryGraphNode[]> = { all: [], crystal: [], project: [], agent: [], entity: [], memory: [], resource: [] };
    for (const node of nodes) {
      if (!visibleIds.has(node.id)) continue;
      grouped.all.push(node);
      if (node.kind !== "folder" && node.kind !== "root") grouped[node.kind].push(node);
    }
    return grouped;
  }, [nodes, visibleIds]);
  const entries = groups[tab];
  const pages = Math.max(1, Math.ceil(entries.length / LEDGER_PAGE_SIZE));
  const index = Math.min(page, pages - 1);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [tab, index, visibleIds]);

  return <section className={cn("flex min-h-0 flex-col", !selected && "flex-1")}>
    <header className="shrink-0 space-y-2 border-b border-border-subtle px-3 py-2.5">
      <h3 className="text-[14px] font-semibold text-primary">{t("memory.graphLedger")}</h3>
      <div className="flex flex-wrap gap-1" role="group" aria-label={t("memory.graphLedger")}>
        {ledgerTabs.map((value) => <button key={value} type="button" aria-pressed={value === tab}
          className={cn("rounded-md border border-border-subtle px-1.5 py-0.5 text-[11px] hover:bg-surface-hover",
            value === tab ? "bg-surface-hover font-medium text-primary" : "text-muted")}
          onClick={() => { setTab(value); setPage(0); }}>
          {t("memory.graphLedgerTab." + value)} <span className="tabular-nums text-muted">{groups[value].length}</span>
        </button>)}
      </div>
      <p className="text-[11px] tabular-nums text-muted">
        {t("memory.graphStats", { nodes: groups.all.length, edges: edgeCount, clusters: clusterCount, crystals: groups.crystal.length })}
      </p>
    </header>
    {!entries.length && <p className="p-3 text-[12px] text-muted">{t("memory.graphNoMatches")}</p>}
    <ul ref={listRef} className={cn("min-h-0 space-y-0.5 overflow-auto px-2 py-1.5", selected ? "max-h-32" : "flex-1")}>
      {entries.slice(index * LEDGER_PAGE_SIZE, (index + 1) * LEDGER_PAGE_SIZE).map((node) => {
        const sources = node.sourceAgents?.map((slug) => agentLabel(slug, agentLabels)).join(", ");
        const sourceDescription = sources ? t("memory.sourceAgent") + ": " + sources : undefined;
        return <li key={node.id}>
          <button type="button" aria-label={names.get(node.id)} aria-description={sourceDescription} aria-pressed={selected === node.id} onClick={() => onJump(node.id)}
            className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-hover",
              selected === node.id && "bg-surface-hover")}>
            {dot(node, clusters.get(node.cluster ?? "")?.palette)}
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-primary">{names.get(node.id)}</span>
            {sources && <span title={sourceDescription}
              className="max-w-[35%] truncate rounded-full bg-surface-hover px-1.5 py-0.5 text-[11px] text-muted">{sources}</span>}
            <span className="shrink-0 text-[11px] tabular-nums text-muted" title={node.kind === "crystal"
              ? t("memory.graphEvidence", { count: node.evidenceCount ?? 0 }) : t("memory.graphDegree", { count: node.degree })}>
              {node.kind === "crystal" ? t("memory.graphLevel", { level: node.level ?? 1 }) + " · " + (node.evidenceCount ?? 0) : node.degree}
            </span>
          </button>
        </li>;
      })}
    </ul>
    {pages > 1 && <div className="flex shrink-0 items-center justify-end gap-1 border-t border-border-subtle px-2 py-1 text-[11px] tabular-nums text-muted">
      <IconButton icon={ChevronLeft} label={t("memory.graphPreviousPage")} onClick={() => setPage(index - 1)} disabled={index === 0} />
      <span>{t("memory.graphPage", { page: index + 1, pages })}</span>
      <IconButton icon={ChevronRight} label={t("memory.graphNextPage")} onClick={() => setPage(index + 1)} disabled={index + 1 === pages} />
    </div>}
  </section>;
}

function IconButton({ icon: Icon, label, onClick, disabled }: {
  icon: typeof Plus; label: string; onClick: () => void; disabled?: boolean;
}) {
  return <button type="button" className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted hover:bg-surface-hover hover:text-primary disabled:opacity-40"
    title={label} aria-label={label} onClick={onClick} disabled={disabled}><Icon size={15} aria-hidden="true" /></button>;
}


function GraphInspector({ node, nodes, cluster, agentLabels, edges, documents, onJump, onClose, onOpenInExplorer }: {
  node: MemoryGraphNode; nodes: Map<string, MemoryGraphNode>; cluster?: MemoryGraphCluster; edges: MemoryGraphEdge[]; documents: Map<string, string>;
  agentLabels: ReadonlyMap<string, string>;
  onJump: (id: string) => void; onClose: () => void; onOpenInExplorer?: (uri: string, isDir: boolean) => void;
}) {
  const { t } = useTranslation();
  const uri = node.uri;
  const cacheUri = uri ? normalizeMemoryUri(uri) : "";
  const [document, setDocument] = useState<{ text: string } | { error: true } | undefined>(() => {
    const cached = cacheUri && !node.isDir ? documents.get(cacheUri) : undefined;
    return cached === undefined ? undefined : { text: cached };
  });
  const name = (entry: MemoryGraphNode) => entry.kind === "root" ? t(entry.label) : entry.label;
  useEffect(() => {
    if (!uri || node.isDir) return;
    const cached = documents.get(cacheUri);
    if (cached !== undefined) {
      documents.delete(cacheUri);
      documents.set(cacheUri, cached);
      return;
    }
    let active = true;
    void memoryApi<string>("/content/read?uri=" + encodeURIComponent(uri)).then(
      ({ result }) => {
        if (!active) return;
        if (typeof result !== "string") {
          setDocument({ error: true });
          return;
        }
        documents.set(cacheUri, result);
        if (documents.size > DOCUMENT_CACHE_LIMIT) documents.delete(documents.keys().next().value!);
        setDocument({ text: result });
      },
      () => { if (active) setDocument({ error: true }); },
    );
    return () => { active = false; };
  }, [uri, cacheUri, node.isDir, documents]);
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
  return <section aria-label={t("memory.graphInspector")}
    className="min-h-0 flex-1 space-y-4 overflow-auto border-t border-border-subtle px-4 py-3">
    <header className="space-y-2">
      <div className="flex items-start justify-between gap-2">
        <h2 className="break-words text-[17px] font-semibold leading-tight">{name(node)}</h2>
        <IconButton icon={X} label={t("memory.graphCloseInspector")} onClick={onClose} />
      </div>
      <div className="flex flex-wrap gap-1.5">
        <NodeBadge node={node} cluster={cluster} />
        {cluster && <span className={cn(pill, "text-muted")}>{cluster.label}</span>}
        <SourceAgentBadges agents={node.sourceAgents} labels={agentLabels} showLabel />
      </div>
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
      <p className="whitespace-pre-wrap break-words text-[12px] leading-5 text-muted">{node.summary || node.abstract}</p>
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
              {dot(neighbor)}<span className="break-all">{name(neighbor)}</span>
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
  </section>;
}
