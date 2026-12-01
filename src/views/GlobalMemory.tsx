import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Brain, Download, ExternalLink, FileText, Folder, Play, Plug, RefreshCw, RotateCw, Search, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AgentIcon } from "../components/AgentIcon";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { SourceAgentBadges, SourceAgentFilter } from "../components/MemoryAgentSources";
import { MemoryGraphView } from "../components/MemoryGraphView";
import { SkillMarkdown } from "../components/SkillMarkdown";
import { useMcpMutation, useMcpSnapshot } from "../hooks/useMcp";
import { AGENT_SOURCES_URI, agentLabel, agentsForUri, loadAgentSources, parseAgentSources } from "../lib/agentSources";
import { mcpError, mcpRequest, type McpAgent, type McpPreview, type McpRequest } from "../lib/mcp";
import {
  MEMORY_ROOT, OPENCODE_GO_MODELS, OPENVIKING_MCP_NAME, memoryApi, memoryRequest, normalizeMemoryUri,
  type MemoryConfigUpdate, type MemoryDirectoryEntry, type MemoryHistoryImportResult, type MemoryRequest, type MemorySearchHit,
  type MemorySearchResult, type MemorySnapshot, type MemoryTestResult,
} from "../lib/memory";
import { cn } from "../utils";
import { canConfigureMcpAgent, isVisibleMcpAgent, McpStatusBadge } from "./mcpShared";

const tabs = ["studio", "graph", "explorer", "config"] as const;
const roots = [
  { uri: MEMORY_ROOT, label: "memory.memories" },
  { uri: "viking://resources", label: "memory.resources" },
  { uri: "viking://agent/skills", label: "memory.skills" },
];
const pageSize = 100;
const secondary = "app-toolbar-button app-toolbar-button-secondary disabled:opacity-50";
const primary = "app-toolbar-button app-toolbar-button-primary disabled:opacity-50";
const field = "app-input w-full min-w-0";
const badge = "rounded-full border px-2 py-0.5 text-[11px] font-medium";
const green = "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
const neutral = "border-border bg-surface-hover text-muted";
const errorText = "break-words text-[13px] text-red-600 dark:text-red-400";
type ExplorerTarget = { uri: string; isDir: boolean };

function agentServer(agent: McpAgent) {
  return agent.servers.find(({ name }) => name === OPENVIKING_MCP_NAME);
}

function ServicePrompt({ onStart, canStart }: { onStart: () => void; canStart: boolean }) {
  const { t } = useTranslation();
  return <div className="app-panel flex flex-col items-start gap-3 p-6">
    <h2 className="text-[14px] font-semibold">{t("memory.stoppedTitle")}</h2>
    <p className="max-w-xl text-[13px] leading-6 text-muted">{t("memory.stoppedDescription")}</p>
    <button className={primary} disabled={!canStart} onClick={onStart}>
      <Play className="h-4 w-4" />{t("memory.startService")}
    </button>
  </div>;
}

export function GlobalMemory() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<(typeof tabs)[number]>("studio");
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [serviceError, setServiceError] = useState("");
  const [pending, setPending] = useState(false);
  const serviceBusy = useRef(false);
  const [studioReload, setStudioReload] = useState(0);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [explorerTarget, setExplorerTarget] = useState<ExplorerTarget>();
  const [importPreview, setImportPreview] = useState<MemoryHistoryImportResult | null>(null);
  const [importPhase, setImportPhase] = useState<"preview" | "execute" | null>(null);
  const importBusy = useRef(false);
  const [draft, setDraft] = useState<MemoryConfigUpdate | null>(null);
  const [modelResult, setModelResult] = useState<MemoryTestResult | null>(null);
  const { data: mcp, error: mcpErrorText, refresh: refreshMcp } = useMcpSnapshot();
  const mutation = useMcpMutation(undefined, refreshMcp);
  const [syncing, setSyncing] = useState(false);
  const syncBusy = useRef(false);
  const [agentErrors, setAgentErrors] = useState<Record<string, string>>({});
  const agents = mcp?.agents.filter(isVisibleMcpAgent) ?? [];
  const available = agents.filter(canConfigureMcpAgent);
  const entry = mcp?.entries.find(({ name }) => name === OPENVIKING_MCP_NAME);
  const covered = entry ? available.filter((agent) => {
    const status = agentServer(agent)?.status;
    return status === "managed" || status === "external";
  }).length : 0;

  useEffect(() => {
    let active = true;
    void memoryRequest<MemorySnapshot>({ action: "snapshot" }).then(
      (data) => { if (active) setSnapshot(data); },
      (error) => { if (active) setServiceError(mcpError(error)); },
    );
    return () => { active = false; };
  }, []);

  async function serviceAction(request: MemoryRequest) {
    if (serviceBusy.current) return;
    serviceBusy.current = true;
    setPending(true);
    setServiceError("");
    if (request.action === "test_models" || request.action === "save_config") setModelResult(null);
    try {
      if (request.action === "test_models") {
        setModelResult(await memoryRequest<MemoryTestResult>(request));
      } else {
        const data = await memoryRequest<MemorySnapshot>(request);
        setSnapshot(data);
        if (request.action === "restart") setStudioReload((value) => value + 1);
        if (request.action === "save_config") {
          setDraft(null);
          toast.success(t(data.running ? "memory.savedRestart" : "memory.saved"));
        }
      }
    } catch (error) {
      setServiceError(mcpError(error));
      if (["start", "stop", "restart"].includes(request.action)) {
        const data = await memoryRequest<MemorySnapshot>({ action: "snapshot" }).catch(() => null);
        if (data) setSnapshot(data);
      }
    } finally {
      serviceBusy.current = false;
      setPending(false);
    }
  }

  async function previewHistory() {
    if (importBusy.current || serviceBusy.current || !snapshot?.running) return;
    importBusy.current = true;
    setImportPhase("preview");
    try {
      const result = await memoryRequest<MemoryHistoryImportResult>({ action: "import_history", dry_run: true });
      if (Object.values(result.discovered).some((count) => count > 0)) setImportPreview(result);
      else if (result.failed_items) toast.error(t("memory.importHistoryPreviewFailed"));
      else toast.success(t("memory.importHistoryEmpty"));
    } catch (error) {
      toast.error(t("memory.importHistoryPreviewFailed"), { description: mcpError(error) });
    } finally {
      importBusy.current = false;
      setImportPhase(null);
    }
  }

  async function executeHistory() {
    if (importBusy.current) return;
    importBusy.current = true;
    setImportPhase("execute");
    try {
      const result = await memoryRequest<MemoryHistoryImportResult>({
        action: "import_history", dry_run: false, no_commit: false,
      });
      const details = [
        t("memory.importHistoryImported", { count: result.imported_resources }),
        t("memory.importHistoryCommitted", { count: result.committed_chunks }),
        t("memory.importHistorySkipped", { count: result.skipped_cached + result.skipped_noise }),
        result.failed_items > 0 && t("memory.importHistoryFailedCount", { count: result.failed_items }),
      ].filter(Boolean).join(" · ");
      if (result.failed_items) {
        toast.error(t(result.imported_resources || result.committed_chunks ? "memory.importHistoryPartial" : "memory.importHistoryFailed"), { description: details });
      } else toast.success(t("memory.importHistoryDone"), { description: details });
    } catch (error) {
      toast.error(t("memory.importHistoryFailed"), { description: mcpError(error) });
    } finally {
      setMemoryRevision((value) => value + 1);
      setImportPhase(null);
      importBusy.current = false;
    }
  }

  async function deploy(targets: McpAgent[], enable: boolean) {
    if (!mcp || !snapshot || syncBusy.current || !targets.length) return;
    syncBusy.current = true;
    setSyncing(true);
    const errors = { ...agentErrors };
    for (const agent of targets) delete errors[agent.key];
    setAgentErrors(errors);
    try {
      if (enable) {
        await mutation.run({
          action: "save", name: OPENVIKING_MCP_NAME, update: Boolean(entry),
          server: { transport: "http", url: snapshot.mcp_url },
          description: entry?.description ?? t("memory.mcpDescription"),
          tags: entry?.tags ?? ["memory"],
        });
      }
      const deployRequest: Extract<McpRequest, { action: "deploy" }> = {
        action: "deploy", names: [OPENVIKING_MCP_NAME], agents: targets.map(({ key }) => key),
        enable, adopt: enable,
      };
      let selected = deployRequest.agents;
      try {
        await mcpRequest({ ...deployRequest, preview: true });
      } catch {
        // A conflict in one client should not block every other client.
        const results = await Promise.allSettled(targets.map(({ key }) =>
          mcpRequest({ ...deployRequest, agents: [key], preview: true })));
        selected = targets.flatMap(({ key }, index) => {
          const result = results[index];
          if (result.status === "fulfilled") return [key];
          errors[key] = mcpError(result.reason);
          return [];
        });
        setAgentErrors({ ...errors });
      }
      if (selected.length) {
        const result = await mutation.run<McpPreview>({ ...deployRequest, agents: selected });
        const count = new Set(result.operations.map(({ agent }) => agent)).size;
        toast.success(t(enable ? "memory.synced" : "memory.disabled", { count }));
      }
      if (selected.length < targets.length) {
        toast.error(t("memory.syncPartial", { count: targets.length - selected.length }));
        setTab("config");
      }
    } catch (error) {
      toast.error(t("memory.syncFailed"), { description: mcpError(error) });
      setTab("config");
    } finally {
      syncBusy.current = false;
      setSyncing(false);
    }
  }

  const busy = syncing || mutation.busy;
  const servicePending = pending || importPhase !== null || importPreview !== null;
  const canSync = Boolean(snapshot && available.length && !busy && !pending);
  const canStart = Boolean(snapshot?.installed && !pending && !snapshot.error);
  const openStudio = () => {
    if (snapshot?.running) void openUrl(snapshot.studio_url).catch((error) => toast.error(mcpError(error)));
  };
  const refresh = () => {
    void serviceAction({ action: "snapshot" });
    void refreshMcp();
  };
  function selectTab(item: (typeof tabs)[number]) {
    if (item === "explorer" && tab !== "explorer") setExplorerTarget(undefined);
    setTab(item);
  }
  function openGraphNodeInExplorer(uri: string, isDir: boolean) {
    setExplorerTarget({ uri, isDir });
    setTab("explorer");
  }

  return <div className="app-page min-h-0 min-w-0 flex-1 gap-4 pb-0">
    <header className="app-page-header flex shrink-0 flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="app-page-title flex items-center gap-2">
          <Brain className="h-5 w-5 text-accent-light" />{t("memory.title")}
        </h1>
        {snapshot && <span className={cn(badge, snapshot.healthy ? green : neutral)} role="status">
          {t(snapshot.healthy ? "memory.running" : snapshot.running ? "memory.unhealthy" : "memory.stopped", { port: snapshot.port })}
        </span>}
        {mcp && <span className={cn(badge, neutral)} role="status">{t("memory.coverage", { present: covered, total: available.length })}</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={snapshot?.running ? servicePending : !canStart}
          onClick={() => void serviceAction({ action: snapshot?.running ? "stop" : "start" })}>
          {snapshot?.running ? <Square className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          {t(snapshot?.running ? "memory.stop" : "memory.start")}
        </button>
        {snapshot?.running && <button className={secondary} disabled={servicePending}
          onClick={() => void serviceAction({ action: "restart" })}>
          <RotateCw className="h-4 w-4" />{t("memory.restart")}
        </button>}
        <button className={secondary} disabled={!canSync} onClick={() => void deploy(available, true)}>
          <Plug className="h-4 w-4" />{t("memory.syncAll")}
        </button>
        <button className={secondary} disabled={!snapshot?.running} onClick={openStudio}>
          <ExternalLink className="h-4 w-4" />{t("memory.openStudio")}
        </button>
        <button className={secondary} disabled={!snapshot?.running || servicePending} onClick={() => void previewHistory()}>
          <Download className="h-4 w-4" />{t("memory.importHistory")}
        </button>
        <button className={secondary} disabled={pending} onClick={refresh}>
          <RefreshCw className="h-4 w-4" />{t("mcp.refresh")}
        </button>
      </div>
    </header>
    <nav className="app-segmented app-toolbar-segmented w-fit max-w-full shrink-0 overflow-x-auto" aria-label={t("memory.title")}>
      {tabs.map((item) => <button key={item} aria-pressed={tab === item}
        className={cn("app-segmented-button whitespace-nowrap", tab === item && "app-segmented-button-active")}
        onClick={() => selectTab(item)}>{t(`memory.${item}`)}</button>)}
    </nav>
    {pending && <p role="status" className="text-[13px] text-muted">{t("memory.working")}</p>}
    {importPhase && <p role="status" className="text-[13px] text-muted">
      {t(importPhase === "preview" ? "memory.importHistoryScanning" : "memory.importHistoryRunning")}
    </p>}
    <ConfirmDialog open={importPreview !== null} title={t("memory.importHistory")}
      message={t("memory.importHistoryConfirmDescription")} tone="warning" lockWhileRunning
      details={importPreview ? [
        ...Object.entries(importPreview.discovered).map(([source, count]) => t(
          source === "codex" || source === "claude" ? "memory.importHistoryDiscovered" : "memory.importHistoryDiscoveredFiles",
          { source: agentLabel(source), count },
        )),
        importPreview.planned_resources != null && importPreview.planned_chunks != null
          ? t("memory.importHistoryPlan", { resources: importPreview.planned_resources, chunks: importPreview.planned_chunks }) : "",
        importPreview.failed_items > 0 ? t("memory.importHistoryScanFailures", { count: importPreview.failed_items }) : "",
      ].filter(Boolean) : undefined}
      confirmLabel={t("memory.importHistoryConfirm")} onClose={() => setImportPreview(null)} onConfirm={executeHistory} />
    {serviceError && <p role="alert" className={errorText}>{serviceError}</p>}
    {snapshot?.error && <p role="alert" className={errorText}>{t(`memory.${snapshot.error}`)}</p>}
    {!snapshot && !serviceError && <p role="status" className="text-[13px] text-muted">{t("memory.loading")}</p>}
    {snapshot && tab === "studio" && (snapshot.running ? <>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <span className="mr-auto break-all font-mono text-[12px] text-muted">{snapshot.studio_url}</span>
        <button className={secondary} onClick={() => setStudioReload((value) => value + 1)}>
          <RefreshCw className="h-4 w-4" />{t("memory.reloadStudio")}
        </button>
        <button className={secondary} onClick={openStudio}><ExternalLink className="h-4 w-4" />{t("memory.openStudio")}</button>
      </div>
      <div className="app-panel flex min-h-[380px] flex-1 flex-col overflow-hidden">
        <iframe key={studioReload} title={t("memory.studioTitle")} src={snapshot.studio_url}
          sandbox="allow-same-origin allow-scripts allow-forms allow-downloads"
          className="min-h-0 w-full flex-1 border-0 bg-surface" />
      </div>
    </> : <ServicePrompt canStart={canStart} onStart={() => void serviceAction({ action: "start" })} />)}
    {snapshot && tab === "graph" && (snapshot.running
      ? <MemoryGraphView key={snapshot.port} revision={memoryRevision} onOpenInExplorer={openGraphNodeInExplorer} />
      : <ServicePrompt canStart={canStart} onStart={() => void serviceAction({ action: "start" })} />)}
    {snapshot && tab === "explorer" && (snapshot.running
      ? <MemoryExplorer key={snapshot.port} target={explorerTarget} refreshRevision={memoryRevision} />
      : <ServicePrompt canStart={canStart} onStart={() => void serviceAction({ action: "start" })} />)}
    {tab === "config" && <>
      <section className="app-panel space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold">{t("memory.agents")}</h2>
          <button className={secondary} disabled={!canSync} onClick={() => void deploy(available, true)}>
            <Plug className="h-4 w-4" />{t("memory.syncAll")}
          </button>
        </div>
        {mcpErrorText && <p role="alert" className={errorText}>{mcpErrorText}</p>}
        {mcp && !agents.length && <p className="text-[13px] text-muted">{t("memory.noAgents")}</p>}
        <div className="grid gap-2 lg:grid-cols-2">
          {agents.map((agent) => {
            const server = agentServer(agent);
            const direct = server?.owners?.includes("direct") && server.status === "managed";
            const blocked = server?.status === "conflict" || server?.status === "changed";
            const action = direct ? "disable" : server?.status === "external" || server?.status === "disabled" ? "adopt"
              : server?.status === "outdated" || server?.status === "managed" ? "syncAgent" : "enable";
            return <div key={agent.key} className="min-w-0 rounded-lg border border-border-subtle p-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <AgentIcon agentKey={agent.key} displayName={agent.name} className="h-6 w-6" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={agent.name}>{agent.name}</span>
                <McpStatusBadge status={server?.status ?? "absent"} />
                <button className="app-button-sm disabled:opacity-50" disabled={busy || pending || !snapshot || !canConfigureMcpAgent(agent) || blocked}
                  onClick={() => void deploy([agent], !direct)}>{t(`memory.${action}`)}</button>
              </div>
              {(agentErrors[agent.key] || agent.error) && <p className={cn(errorText, "mt-1")}>{agentErrors[agent.key] || agent.error}</p>}
            </div>;
          })}
        </div>
      </section>
      {snapshot && <MemorySettings snapshot={snapshot} config={draft ?? snapshot.config} dirty={draft !== null}
        pending={servicePending} result={modelResult} onChange={setDraft}
        onSave={(config) => void serviceAction({ action: "save_config", config })}
        onTest={() => void serviceAction({ action: "test_models" })} />}
    </>}
  </div>;
}

function MemorySettings({ snapshot, config, dirty, pending, result, onChange, onSave, onTest }: {
  snapshot: MemorySnapshot; config: MemoryConfigUpdate; dirty: boolean; pending: boolean; result: MemoryTestResult | null;
  onChange: (config: MemoryConfigUpdate) => void; onSave: (config: MemoryConfigUpdate) => void; onTest: () => void;
}) {
  const { t } = useTranslation();
  const inputs = [
    { key: "embedding_provider", label: "embeddingProvider" },
    { key: "embedding_api_base", label: "embeddingUrl", type: "url" },
    { key: "embedding_model", label: "embeddingModel" },
    { key: "embedding_dimension", label: "dimension", type: "number" },
    { key: "workspace", label: "workspace" },
    { key: "host", label: "host" },
    { key: "port", label: "port", type: "number", max: 65535 },
  ] as const;
  const update = (key: keyof MemoryConfigUpdate, value: string | number) => onChange({ ...config, [key]: value });
  const probe = (ok: boolean, ms: number | null, code: string | null) =>
    ok ? t(ms === null ? "memory.probePassed" : "memory.probeLatency", { ms })
      : t("memory.probeFailed", { reason: t(`memory.probeError.${code ?? "failed"}`) });

  return <section className="app-panel space-y-4 p-4">
    <div className="space-y-1">
      <h2 className="text-[14px] font-semibold">{t("memory.settings")}</h2>
      <p className="break-all font-mono text-[12px] text-muted">{snapshot.config_path}</p>
      <p className="break-all text-[12px] text-muted">{t("memory.runtime", { path: snapshot.runtime_dir, version: snapshot.version ?? t("memory.versionUnknown") })}</p>
    </div>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); onSave(config); }}>
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="grid gap-1 text-[13px]">{t("memory.vlmProvider")}
          <input className={field} required value={config.vlm_provider} onChange={(event) => update("vlm_provider", event.target.value)} />
        </label>
        <label className="grid gap-1 text-[13px]">{t("memory.vlmModel")}
          <input className={field} list="memory-vlm-models" required value={config.vlm_model}
            onChange={(event) => update("vlm_model", event.target.value)} />
          <datalist id="memory-vlm-models">{OPENCODE_GO_MODELS.map((model) => <option key={model} value={model} />)}</datalist>
        </label>
        <div className="self-end pb-2">
          <span className={cn(badge, snapshot.opencode_auth_ready ? green : neutral)}>
            {t(snapshot.opencode_auth_ready ? "memory.authReady" : "memory.authMissing")}
          </span>
        </div>
        {inputs.map(({ key, label, ...input }) => <label key={key} className="grid gap-1 text-[13px]">{t(`memory.${label}`)}
          <input className={field} required {...input} min={1} value={config[key] || ""}
            onChange={(event) => update(key, "type" in input && input.type === "number" ? Number(event.target.value) : event.target.value)} />
        </label>)}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={primary} disabled={pending}>{t("memory.saveConfig")}</button>
        <button type="button" className={secondary} disabled={pending || dirty || !snapshot.installed} onClick={onTest}>{t("memory.testModels")}</button>
        {dirty && <span className="text-[12px] text-muted">{t("memory.saveBeforeTest")}</span>}
      </div>
    </form>
    {result && <div className="grid gap-2 text-[13px] sm:grid-cols-2" role="status">
      <p className={result.vlm_ok ? "text-emerald-600 dark:text-emerald-400" : errorText}>{t("memory.vlmProbe", { result: probe(result.vlm_ok, result.vlm_ms, result.vlm_error) })}</p>
      <p className={result.embedding_ok ? "text-emerald-600 dark:text-emerald-400" : errorText}>{t("memory.embeddingProbe", { result: probe(result.embedding_ok, result.embedding_ms, result.embedding_error) })}</p>
    </div>}
    <details className="rounded-lg border border-border-subtle p-3">
      <summary className="cursor-pointer text-[13px] font-medium">{t("memory.logs")}</summary>
      <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all text-[12px] text-muted">{snapshot.log_tail || t("memory.noLogs")}</pre>
    </details>
  </section>;
}

function explorerLocation(target?: ExplorerTarget) {
  if (!target) return { directory: MEMORY_ROOT, ancestors: [] };
  const uri = normalizeMemoryUri(target.uri);
  const directory = target.isDir ? uri : uri.slice(0, uri.lastIndexOf("/"));
  const root = roots.find((entry) => directory === entry.uri || directory.startsWith(entry.uri + "/"))?.uri;
  if (!root || directory === root) return { directory, ancestors: [] };
  const segments = directory.slice(root.length + 1).split("/");
  const ancestors = segments.map((_, index) => index ? root + "/" + segments.slice(0, index).join("/") : root);
  return { directory, ancestors };
}

function MemoryExplorer({ target, refreshRevision }: { target?: ExplorerTarget; refreshRevision: number }) {
  const { t } = useTranslation();
  const [directory, setDirectory] = useState(() => explorerLocation(target).directory);
  const [ancestors, setAncestors] = useState(() => explorerLocation(target).ancestors);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");
  const [agentSources, setAgentSources] = useState(() => parseAgentSources(undefined));
  const [agentFilter, setAgentFilter] = useState("");
  const [search, setSearch] = useState<{ query: string; scope: string } | null>(null);
  const [list, setList] = useState<{ entries?: MemoryDirectoryEntry[]; hits?: MemorySearchHit[]; more?: boolean; error?: string } | null>(null);
  const [file, setFile] = useState<{ uri: string; level: "read" | "abstract" | "overview" } | null>(
    () => target && !target.isDir ? { uri: target.uri, level: "read" } : null,
  );
  const [content, setContent] = useState<{ text?: string; error?: string } | null>(null);
  const [noteKind, setNoteKind] = useState<"memory" | "session">("memory");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [capturing, setCapturing] = useState(false);
  const captureBusy = useRef(false);
  const sessionId = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    void loadAgentSources().then((sources) => { if (active) setAgentSources(sources); });
    return () => { active = false; };
  }, [refreshRevision]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        if (search) {
          const { result } = await memoryApi<MemorySearchResult>("/search/find", {
            query: search.query, target_uri: search.scope || roots.map(({ uri }) => uri), limit: 30,
          });
          const hits = [...result.memories, ...result.resources, ...result.skills]
            .sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
          if (active) setList({ hits });
        } else {
          const { result, has_more } = await memoryApi<MemoryDirectoryEntry[]>(
            `/fs/ls?uri=${encodeURIComponent(directory)}&output=agent&limit=${pageSize}&offset=${offset}`);
          if (active) setList({ entries: result, more: has_more });
        }
      } catch (error) {
        if (active) setList({ error: mcpError(error) });
      }
    };
    void load();
    return () => { active = false; };
  }, [directory, offset, revision, refreshRevision, search]);

  useEffect(() => {
    if (!file) return;
    let active = true;
    const read = async () => {
      try {
        const { result } = await memoryApi<string>(`/content/${file.level}?uri=${encodeURIComponent(file.uri)}`);
        if (active) setContent({ text: result });
      } catch (error) {
        if (active) setContent({ error: mcpError(error) });
      }
    };
    void read();
    return () => { active = false; };
  }, [file, refreshRevision]);

  function browse(uri: string, nextOffset = 0, parents: string[] = []) {
    setList(null);
    setSearch(null);
    setOffset(nextOffset);
    setDirectory(uri);
    setAncestors(parents);
    setRevision((value) => value + 1);
  }
  function read(uri: string, level: NonNullable<typeof file>["level"] = "read") {
    setContent(null);
    setFile({ uri, level });
  }
  function find(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    setList(null);
    setSearch({ query: query.trim(), scope });
  }
  async function capture(event: FormEvent) {
    event.preventDefault();
    if (captureBusy.current || !note.trim()) return;
    captureBusy.current = true;
    setCapturing(true);
    try {
      if (noteKind === "session") {
        if (!sessionId.current) {
          const { result } = await memoryApi<{ session_id: string }>("/sessions", {});
          sessionId.current = result.session_id;
        }
        await memoryApi(`/sessions/${encodeURIComponent(sessionId.current)}/messages`, { role: "user", content: note.trim() });
        toast.success(t("memory.sessionSaved", { id: sessionId.current }));
        sessionId.current = null;
      } else {
        const name = title.trim().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
        if (!name) {
          toast.error(t("memory.titleRequired"));
          return;
        }
        // OpenViking treats create as an upsert, so a unique suffix preserves earlier captures.
        const suffix = Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) => part.toString(36)).join("-");
        const uri = `${MEMORY_ROOT}/notes/${name}-${suffix}.md`;
        await memoryApi("/content/write", { uri, content: note.trim(), mode: "create" });
        browse(`${MEMORY_ROOT}/notes`, 0, [MEMORY_ROOT]);
        read(uri);
        toast.success(t("memory.memorySaved"));
      }
      setTitle("");
      setNote("");
    } catch (error) {
      toast.error(mcpError(error));
    } finally {
      captureBusy.current = false;
      setCapturing(false);
    }
  }
  const root = ancestors[0] ?? directory;
  const parent = ancestors[ancestors.length - 1];
  const indexedOptions = useMemo(() => {
    const options = new Map<string, string>();
    for (const agents of agentSources.items.values()) {
      for (const slug of agents) options.set(slug, agentLabel(slug, agentSources.labels));
    }
    return options;
  }, [agentSources]);
  const matchingDirectories = useMemo(() => {
    const matches = new Set<string>();
    if (search || !agentFilter) return matches;
    const prefix = normalizeMemoryUri(directory) + "/";
    for (const [uri, agents] of agentSources.items) {
      if (!uri.startsWith(prefix) || !agents.includes(agentFilter)) continue;
      const nextSlash = uri.indexOf("/", prefix.length);
      if (nextSlash !== -1) matches.add(uri.slice(0, nextSlash));
    }
    return matches;
  }, [agentFilter, agentSources, directory, search]);
  const fileAgents = file ? agentsForUri(agentSources, file.uri) : [];
  const agentOptions = new Map(indexedOptions);
  const records = (list?.hits ?? list?.entries ?? []).flatMap((entry) => {
    const uri = normalizeMemoryUri(entry.uri);
    if (uri === AGENT_SOURCES_URI) return [];
    const folder = "isDir" in entry && entry.isDir;
    const agents = agentsForUri(agentSources, entry.uri, folder);
    for (const slug of agents) agentOptions.set(slug, agentLabel(slug, agentSources.labels));
    // Unattributed folders can still contain matching files on a deeper page.
    const browsableFolder = folder && (!agents.length || matchingDirectories.has(uri));
    return !agentFilter || agents.includes(agentFilter) || browsableFolder ? [{ entry, folder, agents }] : [];
  });
  for (const slug of [...fileAgents, ...agentsForUri(agentSources, directory, true), agentFilter]) {
    if (slug) agentOptions.set(slug, agentLabel(slug, agentSources.labels));
  }

  return <>
    <form className="app-panel flex shrink-0 flex-wrap items-end gap-2 p-3" onSubmit={find}>
      <label className="grid min-w-[min(100%,13rem)] flex-1 gap-1 text-[13px]">{t("memory.query")}
        <input className={field} required value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("memory.scope")}
        <select className={field} value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="">{t("memory.allScopes")}</option>
          {roots.map(({ uri, label }) => <option key={uri} value={uri}>{t(label)}</option>)}
        </select>
      </label>
      <button className={primary} disabled={!query.trim()}><Search className="h-4 w-4" />{t("memory.find")}</button>
      <SourceAgentFilter options={agentOptions} value={agentFilter} onChange={setAgentFilter} />
    </form>
    <div className="grid min-w-0 gap-4 lg:min-h-min lg:flex-1 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.25fr)] lg:grid-rows-[minmax(min-content,1fr)]">
      <section className="app-panel flex min-h-0 min-w-0 flex-col gap-3 p-4">
        <h2 className="text-[14px] font-semibold">{t(search ? "memory.results" : "memory.directory")}</h2>
        <div className="flex flex-wrap gap-2">
          {roots.map(({ uri, label }) => <button key={uri} className={cn("app-button-sm rounded-full", !search && root === uri && "border-accent text-accent")}
            onClick={() => browse(uri)}>{t(label)}</button>)}
        </div>
        {!search && <div className="flex flex-wrap items-center gap-2">
          {parent && <button className="app-button-sm shrink-0" onClick={() => browse(parent, 0, ancestors.slice(0, -1))}>{t("memory.parent")}</button>}
          <button className="app-button-sm shrink-0" onClick={() => browse(directory, offset, ancestors)}>{t("mcp.refresh")}</button>
          <span className="break-all font-mono text-[12px] text-muted">{directory}</span>
        </div>}
        {!list && <p role="status" className="text-[13px] text-muted">{t("memory.loading")}</p>}
        {list?.error && <p role="alert" className={errorText}>{list.error}</p>}
        {list && !list.error && !records.length && <p className="text-[13px] text-muted">{t("memory.empty")}</p>}
        <ul className="min-h-0 max-h-[min(560px,calc(62vh/var(--app-scale)))] flex-1 space-y-1 overflow-y-auto lg:max-h-none lg:basis-0">
          {records.map(({ entry, folder, agents }, index) => {
            const Icon = folder ? Folder : FileText;
            const level = "level" in entry && entry.level === 0 ? "abstract" : "level" in entry && entry.level === 1 ? "overview" : "read";
            return <li key={`${entry.uri}-${index}`}>
              <button className={cn("flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-hover",
                file?.uri === entry.uri && "bg-surface-active")}
                onClick={() => folder ? browse(entry.uri, 0, [...ancestors, directory]) : read(entry.uri, level)}>
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block break-all text-[13px] font-medium">{"name" in entry ? entry.name : entry.uri}</span>
                  {agents.length > 0 && <span className="mt-1 block"><SourceAgentBadges agents={agents} labels={agentSources.labels} /></span>}
                  {entry.abstract && <span className="block break-words text-[12px] text-muted">{entry.abstract}</span>}
                </span>
                {"score" in entry && entry.score != null && <span className="shrink-0 text-[11px] tabular-nums text-muted">{entry.score.toFixed(3)}</span>}
              </button>
            </li>;
          })}
        </ul>
        {!search && (offset > 0 || list?.more) && <div className="flex gap-2">
          <button className="app-button-sm disabled:opacity-50" disabled={!offset} onClick={() => browse(directory, offset - pageSize, ancestors)}>{t("memory.previous")}</button>
          <button className="app-button-sm disabled:opacity-50" disabled={!list?.more} onClick={() => browse(directory, offset + pageSize, ancestors)}>{t("memory.next")}</button>
        </div>}
      </section>
      <div className="flex min-h-0 min-w-0 flex-col gap-4">
        <section className="app-panel flex min-w-0 flex-1 flex-col gap-3 p-4 lg:min-h-min lg:basis-0">
          <header className="space-y-2">
            <h2 className="text-[14px] font-semibold">{t("memory.reader")}</h2>
            {file && <>
              <p className="break-all font-mono text-[12px] text-muted">{file.uri}</p>
              <SourceAgentBadges agents={fileAgents} labels={agentSources.labels} showLabel showUnknown />
            </>}
          </header>
          {file ? <>
            <div className="app-segmented w-fit max-w-full shrink-0 overflow-x-auto">
              {(["read", "abstract", "overview"] as const).map((level) => <button key={level} aria-pressed={file.level === level}
                className={cn("app-segmented-button", file.level === level && "app-segmented-button-active")}
                onClick={() => read(file.uri, level)}>{t(`memory.${level}`)}</button>)}
            </div>
            {content?.error ? <p role="alert" className={errorText}>{content.error}</p>
              : content ? <div className="min-h-0 max-h-[min(560px,calc(62vh/var(--app-scale)))] flex-1 overflow-auto break-words lg:min-h-24 lg:max-h-none lg:basis-0"><SkillMarkdown content={content.text || t("memory.emptyContent")} /></div>
                : <p role="status" className="text-[13px] text-muted">{t("memory.loading")}</p>}
          </> : <p className="text-[13px] text-muted">{t("memory.selectFile")}</p>}
        </section>
        <form className="app-panel shrink-0 space-y-3 p-4" onSubmit={capture}>
          <h2 className="text-[14px] font-semibold">{t("memory.capture")}</h2>
          <fieldset disabled={capturing} className="grid gap-2">
            <label className="grid gap-1 text-[13px]">{t("memory.captureType")}
              <select className={field} value={noteKind} onChange={(event) => setNoteKind(event.target.value === "session" ? "session" : "memory")}>
                <option value="memory">{t("memory.markdownNote")}</option>
                <option value="session">{t("memory.sessionNote")}</option>
              </select>
            </label>
            {noteKind === "memory" && <label className="grid gap-1 text-[13px]">{t("memory.noteName")}
              <input className={field} required maxLength={80} value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>}
            <label className="grid gap-1 text-[13px]">{t("memory.noteBody")}
              <textarea className={field} required rows={4} value={note} onChange={(event) => setNote(event.target.value)} />
            </label>
            <button className={cn(primary, "justify-self-start")} disabled={!note.trim()}>{t("memory.writeNote")}</button>
          </fieldset>
        </form>
      </div>
    </div>
  </>;
}
