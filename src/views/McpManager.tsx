import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronDown, Copy, Download, LayoutGrid, List, Pencil, Plug, RefreshCw, Search, Settings2, Trash2, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AgentIcon } from "../components/AgentIcon";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DetailSheet } from "../components/DetailSheet";
import { StatusBanner } from "../components/StatusBanner";
import { useApp } from "../context/AppContext";
import { useMcpMutation, useMcpSnapshot } from "../hooks/useMcp";
import {
  mcpCodeClass, mcpError, mcpRequest,
  type McpAgent, type McpDetail, type McpEntry, type McpFormat, type McpImport, type McpPreview, type McpRequest, type McpStatus,
} from "../lib/mcp";
import { cn } from "../utils";
import {
  canConfigureMcpAgent, copyMcpJson, copyMcpText, getMcpAgentAction, isVisibleMcpAgent,
  McpAgentDots, McpEditor, McpFormatSelect, McpStatusBadge, McpTransportBadge,
} from "./mcpShared";

type DeployRequest = Extract<McpRequest, { action: "deploy" }>;
type SaveRequest = Extract<McpRequest, { action: "save" }>;
type ViewMode = "grid" | "list";
type AgentAction = (agent: McpAgent, status: McpStatus, importable: boolean, managedDirect: boolean) => void;

const viewModeKey = "skills-manager:mcp-view-mode";
const toolbarButton = "app-toolbar-button app-toolbar-button-secondary disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent";
const tagClass = "max-w-full truncate rounded-full bg-accent-bg px-2 py-0.5 text-[11px] font-medium text-accent-light";

function ConfigPathForm({ client, busy, onSave }: {
  client: McpAgent; busy: boolean; onSave: (request: Extract<McpRequest, { action: "override" }>) => void;
}) {
  const { t } = useTranslation();
  const [path, setPath] = useState(client.path ?? "");
  const [format, setFormat] = useState<McpFormat>(client.format ?? "standard");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave({ action: "override", agent: client.key, config: { path: path.trim(), format } });
  };

  return <form className="grid gap-3 border-t border-border-subtle p-3" onSubmit={submit}>
    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]">
      <label className="grid gap-1 text-[13px]">{t("mcp.configPath")}
        <input className="app-input w-full" required value={path} onChange={(event) => setPath(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("mcp.format")}
        <McpFormatSelect value={format} onChange={setFormat} />
      </label>
    </div>
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" className="app-button-sm" disabled={busy} onClick={() => onSave({ action: "override", agent: client.key, config: null })}>{t("mcp.resetPath")}</button>
      <button className="app-button-primary-sm" disabled={busy || !path.trim()}>{t("mcp.save")}</button>
    </div>
  </form>;
}

function ClientStatus({ agent, name, busy, inMatrix, onAction }: {
  agent: McpAgent; name: string; busy: boolean; inMatrix?: boolean; onAction: AgentAction;
}) {
  const { t } = useTranslation();
  const server = agent.servers.find((item) => item.name === name);
  const status = server?.status ?? "absent";
  const importable = server?.importable ?? false;
  const managedDirect = server?.owners?.includes("direct") ?? false;
  const action = getMcpAgentAction(status, importable, managedDirect);
  return <div className="flex flex-wrap items-center gap-2">
    <McpStatusBadge status={status} />
    {canConfigureMcpAgent(agent) && (!inMatrix || action !== "inspect") &&
      <button type="button" className="app-button-sm" disabled={busy}
        onClick={(event) => { event.stopPropagation(); onAction(agent, status, importable, managedDirect); }}>
        {t(`mcp.${action}`)}
      </button>}
  </div>;
}

function McpEntryItem({ entry, grid, busy, selected, canDelete, sync, membership, onSelect, onOpen, onCopy, onDelete }: {
  entry: McpEntry; grid: boolean; busy: boolean; selected: boolean; canDelete: boolean;
  sync: ReactNode; membership: ReactNode;
  onSelect: (checked: boolean) => void; onOpen: () => void; onCopy: () => void; onDelete: () => void;
}) {
  const { t } = useTranslation();
  const identity = <div className="flex min-w-0 flex-1 items-center gap-2">
    <input type="checkbox" className="shrink-0 accent-accent" aria-label={t("mcp.selectEntry", { name: entry.name })} checked={selected}
      onClick={(event) => event.stopPropagation()} onChange={(event) => onSelect(event.target.checked)} />
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <button type="button" className="min-w-0 max-w-full truncate rounded-md text-left text-[14px] font-semibold hover:text-accent-light focus-visible:outline-accent" title={entry.name}
        onClick={(event) => { event.stopPropagation(); onOpen(); }}>{entry.name}</button>
      <McpTransportBadge transport={entry.transport} />
    </div>
  </div>;
  const metadata = <>
    {entry.description && <p className={cn("break-words text-[12px] text-muted", grid ? "line-clamp-2" : "line-clamp-1")} title={entry.description}>{entry.description}</p>}
    {entry.tags.length > 0 && <div className="flex flex-wrap items-center gap-1.5">
      {entry.tags.map((tag) => <span key={tag} title={tag} className={tagClass}>{tag}</span>)}
    </div>}
  </>;
  const actions = <div className="flex shrink-0 items-center">
    {([
      { label: "mcp.copyJson", Icon: Copy, action: onCopy, disabled: busy },
      { label: "mcp.edit", Icon: Pencil, action: onOpen, disabled: busy },
      { label: "mcp.delete", Icon: Trash2, action: onDelete, disabled: busy || !canDelete },
    ]).map(({ label, Icon, action, disabled }) => <button key={label} type="button" className="app-icon-button" aria-label={t(label)} title={t(label)}
      disabled={disabled} onClick={(event) => { event.stopPropagation(); action(); }}>
      <Icon className="h-4 w-4" />
    </button>)}
  </div>;
  const syncControls = <div className={cn("flex min-w-0 flex-wrap items-center gap-2", grid && "mt-3 border-t border-border-subtle pt-3")}>
    <div className="min-w-0 flex-1">{sync}</div>
    {membership}
  </div>;

  return <li onClick={onOpen} className={cn(
    "min-w-0 cursor-pointer",
    grid ? "app-panel flex flex-col p-4 transition-all hover:border-border" : "flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 transition-colors hover:bg-surface-hover",
  )}>
    {grid ? <>
      <div className="flex items-start justify-between gap-1">{identity}{actions}</div>
      <div className="mt-2 flex flex-1 flex-col gap-2 empty:hidden">{metadata}</div>
      {syncControls}
    </> : <>
      <div className="grid min-w-[180px] flex-1 gap-1">{identity}{metadata}</div>
      <div className="max-w-full">{syncControls}</div>
      <div className="ml-auto">{actions}</div>
    </>}
  </li>;
}

function McpJsonPreview({ name, projectId }: { name: string; projectId?: string }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ text: string } | { error: string } | null>(null);

  useEffect(() => {
    let current = true;
    void mcpRequest<{ text: string }>({ action: "render", names: [name], format: "standard" }, projectId)
      .then((value) => { if (current) setResult(value); })
      .catch((error: unknown) => { if (current) setResult({ error: mcpError(error) }); });
    return () => { current = false; };
  }, [name, projectId]);

  if (!result) return <p role="status" className="mt-2 text-[13px] text-muted">{t("mcp.loading")}</p>;
  if ("error" in result) return <p role="alert" className="mt-2 text-[13px] text-red-600 dark:text-red-400">{result.error}</p>;
  return <textarea className={cn(mcpCodeClass, "mt-2")} rows={8} readOnly spellCheck={false} value={result.text} aria-label={t("mcp.jsonPreview")} />;
}

function McpDetailContent({ name, projectId, agents, highlightedAgent, busy, onAction, onCopy, onSave }: {
  name: string; projectId?: string; agents: McpAgent[]; highlightedAgent?: string; busy: boolean;
  onAction: AgentAction; onCopy: () => void; onSave: (request: SaveRequest) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<{ value: McpDetail } | { error: string } | null>(null);
  const [showJson, setShowJson] = useState(false);
  const highlightedRow = useRef<HTMLLIElement>(null);

  useEffect(() => {
    let current = true;
    void mcpRequest<McpDetail>({ action: "detail", name }, projectId)
      .then((value) => { if (current) setDetail({ value }); })
      .catch((error: unknown) => { if (current) setDetail({ error: mcpError(error) }); });
    return () => { current = false; };
  }, [name, projectId]);

  useEffect(() => {
    highlightedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [highlightedAgent]);

  return <div className="mcp-detail-content grid gap-5">
    <section className="grid gap-2">
      <h3 className="text-[14px] font-semibold">{t("mcp.agentSyncStatus")}</h3>
      {agents.length ? <ul className="app-panel divide-y divide-border-subtle overflow-hidden">
        {agents.map((agent) => {
          const server = agent.servers.find((item) => item.name === name);
          const highlighted = agent.key === highlightedAgent;
          return <li key={agent.key} ref={highlighted ? highlightedRow : undefined}
            className={cn("grid gap-1 px-3 py-2", highlighted && "bg-accent-bg")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
                <AgentIcon agentKey={agent.key} className="h-6 w-6" />
                <span className="break-all">{agent.name}</span>
              </span>
              <ClientStatus agent={agent} name={name} busy={busy} inMatrix onAction={onAction} />
            </div>
            {server?.status === "conflict" &&
              <p className="pl-8 text-[12px] text-red-600 dark:text-red-400">{t(server.importable ? "mcp.conflictHint" : "mcp.unsupported")}</p>}
          </li>;
        })}
      </ul> : <p className="text-[13px] text-muted">{t("mcp.noTargets")}</p>}
    </section>
    <section className="app-panel relative p-3">
      <details onToggle={(event) => setShowJson(event.currentTarget.open)}>
        <summary className="min-h-8 cursor-pointer pr-32 text-[14px] font-semibold leading-8">{t("mcp.jsonPreview")}</summary>
        {showJson && <McpJsonPreview name={name} projectId={projectId} />}
      </details>
      <button type="button" className="app-button-sm absolute right-3 top-3" disabled={busy} onClick={onCopy}>
        <Copy className="h-3.5 w-3.5" />{t("mcp.copyJson")}
      </button>
    </section>
    <section className="border-t border-border-subtle pt-4">
      {!detail && <p role="status" className="text-[13px] text-muted">{t("mcp.loading")}</p>}
      {detail && ("error" in detail
        ? <StatusBanner title={t("mcp.readError")} description={detail.error} tone="danger" />
        : <McpEditor initialName={name} detail={detail.value} update embedded busy={busy} onSave={onSave} />)}
    </section>
  </div>;
}

function ManualMcpConfig({ names, projectId, busy }: { names: string[]; projectId?: string; busy: boolean }) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<McpFormat>("standard");
  const [generating, setGenerating] = useState(false);
  const [output, setOutput] = useState<{ key: string; text: string } | null>(null);
  const outputKey = JSON.stringify([format, names]);
  const text = output?.key === outputKey ? output.text : "";

  const generate = async () => {
    setGenerating(true);
    setOutput(null);
    try {
      const result = await mcpRequest<{ text: string }>({ action: "render", names, format }, projectId);
      setOutput({ key: outputKey, text: result.text });
    } catch (error) {
      toast.error(mcpError(error));
    } finally {
      setGenerating(false);
    }
  };
  return <section className="app-panel grid gap-3 p-4">
    <h2 className="text-[14px] font-semibold">{t("mcp.manualConfig")}</h2>
    <p className="text-[13px] text-muted">{t("mcp.manualConfigHint")}</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid min-w-[200px] gap-1 text-[13px]">{t("mcp.format")}
        <McpFormatSelect value={format} onChange={setFormat} />
      </label>
      <button className="app-button-sm mb-1" disabled={busy || generating || !names.length} onClick={() => void generate()}>{t("mcp.generateConfig")}</button>
    </div>
    {text && <>
      <textarea className={mcpCodeClass} value={text} rows={8} readOnly aria-label={t("mcp.manualConfig")} />
      <div><button className="app-button-sm" onClick={() => void copyMcpText(text)}>{t("mcp.copy")}</button></div>
    </>}
  </section>;
}

export function McpManager({ projectId, agentKey, workspaceTitle }: { projectId?: string; agentKey?: string; workspaceTitle?: string }) {
  const { t } = useTranslation();
  const { presets, viewedPreset } = useApp();
  const { data, error, refresh } = useMcpSnapshot(projectId);
  const { busy, run } = useMcpMutation(projectId, refresh);
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("");
  const [picks, setPicks] = useState<string[]>([]);
  const [targetKeys, setTargetKeys] = useState<string[]>([]);
  const [batchOpen, setBatchOpen] = useState(false);
  const [presetChoice, setPresetChoice] = useState<{ id: string; viewedId: string; membersOnly: boolean } | null>(null);
  const [detail, setDetail] = useState<{ name: string; agentKey?: string } | null>(null);
  const [pathForm, setPathForm] = useState("");
  const [remove, setRemove] = useState("");
  const [release, setRelease] = useState<{ agent: string; name: string } | null>(null);
  const [undo, setUndo] = useState(false);
  const [preview, setPreview] = useState<{ request: DeployRequest; result: McpPreview } | null>(null);
  const [checking, setChecking] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try { return localStorage.getItem(viewModeKey) === "list" ? "list" : "grid"; }
    catch { return "grid"; }
  });

  const visibleAgents = data?.agents.filter(isVisibleMcpAgent) ?? [];
  const requestedAgent = params.get("agent");
  const activeAgent = agentKey ?? visibleAgents.find((agent) => agent.key === requestedAgent)?.key ?? "";
  const client = data?.agents.find((agent) => agent.key === activeAgent);
  const available = visibleAgents.filter(canConfigureMcpAgent);
  const deployAgents = activeAgent
    ? available.filter((agent) => agent.key === activeAgent).map((agent) => agent.key)
    : available.filter((agent) => targetKeys.includes(agent.key)).map((agent) => agent.key);
  const allTags = Array.from(new Set(data?.entries.flatMap((entry) => entry.tags))).sort();
  const viewedId = viewedPreset?.id ?? "";
  const presetContext = presetChoice?.viewedId === viewedId ? presetChoice : { id: viewedId, viewedId, membersOnly: false };
  const selectedPreset = presets.find((item) => item.id === presetContext.id);
  const searchTerm = query.trim().toLowerCase();
  const entries = data?.entries.filter((entry) => {
    const haystack = [entry.name, entry.description, ...entry.tags].join(" ").toLowerCase();
    return haystack.includes(searchTerm) && (!tag || entry.tags.includes(tag))
      && (!selectedPreset || !presetContext.membersOnly || entry.presets.includes(selectedPreset.id));
  }) ?? [];
  const visibleNames = entries.map((entry) => entry.name);
  const selectedNames = visibleNames.filter((name) => picks.includes(name));
  const allSelected = visibleNames.length > 0 && selectedNames.length === visibleNames.length;
  const busyAny = busy || checking;
  const detailEntry = data?.entries.find((entry) => entry.name === detail?.name);
  const clientConfigs = client?.servers.filter((server) => server.status !== "absent" && !data?.entries.some((entry) => entry.name === server.name)) ?? [];

  const setAgentFilter = (key: string) => {
    const next = new URLSearchParams(params);
    if (key) next.set("agent", key);
    else next.delete("agent");
    setParams(next, { replace: true });
  };
  const changeViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    try { localStorage.setItem(viewModeKey, mode); } catch { /* Keep the in-memory choice. */ }
  };
  const selectAll = (checked: boolean) => setPicks((current) => [
    ...current.filter((name) => !visibleNames.includes(name)),
    ...(checked ? visibleNames : []),
  ]);
  const plan = async (request: DeployRequest) => {
    setChecking(true);
    try {
      const result = await mcpRequest<McpPreview>({ ...request, preview: true }, projectId);
      setPreview({ request, result });
    } catch (error) {
      toast.error(mcpError(error));
      await refresh();
    } finally {
      setChecking(false);
    }
  };
  const planBatch = (enable: boolean, preset?: string) => {
    void plan({ action: "deploy", agents: deployAgents, names: preset ? [] : selectedNames, preset, enable });
  };
  const handleAgentDotClick = (name: string, agent: McpAgent, status: McpStatus, importable: boolean, managedDirect: boolean) => {
    const action = getMcpAgentAction(status, importable, managedDirect);
    if (action === "inspect") {
      setDetail({ name, agentKey: agent.key });
    } else if (action === "release") {
      setRelease({ agent: agent.key, name });
    } else {
      void plan({ action: "deploy", agents: [agent.key], names: [name], enable: action !== "disable", adopt: action === "adopt" });
    }
  };
  const copyJson = async (names: string[]) => {
    setChecking(true);
    try { await copyMcpJson(names, projectId); }
    finally { setChecking(false); }
  };
  const change = async (request: McpRequest) => {
    await run(request).then(() => toast.success(t("mcp.saved"))).catch(() => undefined);
  };
  const importAgent = async (name: string) => {
    if (!client) return;
    await run<McpImport>({ action: "import_agent", agent: client.key, name })
      .then((result) => toast.success(result.added.length ? t("mcp.saved") : t("mcp.alreadyInLibrary")))
      .catch(() => undefined);
  };
  const deployButtons = <>
    <button className="app-button-sm" disabled={busyAny || !deployAgents.length || !selectedNames.length} onClick={() => planBatch(true)}>{t("mcp.enable")}</button>
    <button className="app-button-sm" disabled={busyAny || !deployAgents.length || !selectedNames.length} onClick={() => planBatch(false)}>{t("mcp.disable")}</button>
  </>;
  const presetButtons = selectedPreset && <>
    <button className="app-button-sm" disabled={busyAny || !deployAgents.length || !data?.entries.some((entry) => entry.presets.includes(selectedPreset.id))}
      onClick={() => planBatch(true, selectedPreset.id)}>{t("mcp.applyPreset")}</button>
    <button className="app-button-sm" disabled={busyAny || !deployAgents.length || !available.some((agent) => deployAgents.includes(agent.key)
      && agent.servers.some((server) => server.owners?.includes(`preset:${selectedPreset.id}`)))}
      onClick={() => planBatch(false, selectedPreset.id)}>{t("mcp.removePreset")}</button>
  </>;

  return <div className="app-page gap-4">
    <header className="app-page-header flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="app-page-title flex flex-wrap items-center gap-2">
          <Plug className="h-5 w-5 text-accent-light" />{workspaceTitle || t("mcp.library")}
          <span className="app-badge">{data?.entries.length ?? 0}</span>
        </h1>
        <p className="app-page-subtitle">{t(projectId ? "mcp.projectSubtitle" : "mcp.librarySubtitle")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className={toolbarButton} disabled={busyAny || !entries.length} onClick={() => void copyJson(selectedNames.length ? selectedNames : visibleNames)}>
          <Copy className="h-4 w-4" />{t(selectedNames.length ? "mcp.copySelectedJson" : "mcp.copyAllJson", { count: selectedNames.length })}
        </button>
        {data?.can_undo && <button className={toolbarButton} onClick={() => setUndo(true)} disabled={busyAny}><Undo2 className="h-4 w-4" />{t("mcp.undo")}</button>}
        <button className={toolbarButton} onClick={() => void refresh()} disabled={busyAny}><RefreshCw className="h-4 w-4" />{t("mcp.refresh")}</button>
        <Link className="app-toolbar-button app-toolbar-button-primary" to="/install?view=mcp"><Download className="h-4 w-4" />{t("mcp.install")}</Link>
      </div>
    </header>
    {error && <StatusBanner title={t("mcp.readError")} description={error} tone="danger" />}
    {!data && !error && <p role="status" className="text-[13px] text-muted">{t("mcp.loading")}</p>}
    {data && <>
      <div className="app-toolbar justify-start gap-2">
        <div className="relative min-w-[140px] max-w-[280px] flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <input type="search" aria-label={t("mcp.search")} placeholder={t("mcp.search")} className="app-input w-full pl-9 font-medium"
            value={query} onChange={(event) => setQuery(event.target.value)} autoCapitalize="none" spellCheck={false} />
        </div>
        {!agentKey && <select aria-label={t("mcp.client")} className="app-input max-w-44" value={activeAgent} onChange={(event) => setAgentFilter(event.target.value)}>
          <option value="">{t("mcp.allClients")}</option>
          {visibleAgents.map((agent) => <option key={agent.key} value={agent.key}>{agent.name}</option>)}
        </select>}
        {allTags.length > 0 && <select aria-label={t("mcp.tags")} className="app-input max-w-36" value={tag} onChange={(event) => setTag(event.target.value)}>
          <option value="">{t("mcp.allTags")}</option>
          {allTags.map((item) => <option key={item}>{item}</option>)}
        </select>}
        {presets.length > 0 && <div className="flex items-center gap-1">
          <select aria-label={t("mcp.preset")} className="app-input max-w-40" value={selectedPreset?.id ?? ""}
            onChange={(event) => setPresetChoice({ id: event.target.value, viewedId, membersOnly: Boolean(event.target.value) })}>
            <option value="">{t("mcp.noPreset")}</option>
            {presets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          {selectedPreset && <button type="button" className="app-button-ghost" onClick={() => setPresetChoice({ ...presetContext, membersOnly: !presetContext.membersOnly })}>
            {t(presetContext.membersOnly ? "mcp.showAllServers" : "mcp.showPresetMembers")}
          </button>}
        </div>}
        <div className="app-segmented app-toolbar-segmented shrink-0" role="group" aria-label={t("mcp.viewMode")}>
          {([{ mode: "grid", Icon: LayoutGrid }, { mode: "list", Icon: List }] as const).map(({ mode, Icon }) => {
            const label = t(mode === "grid" ? "mcp.viewGrid" : "mcp.viewList");
            return <button key={mode} type="button" className={cn("app-segmented-button px-2 focus-visible:ring-2 focus-visible:ring-accent", viewMode === mode && "app-segmented-button-active")}
              title={label} aria-label={label} aria-pressed={viewMode === mode} onClick={() => changeViewMode(mode)}>
              <Icon className="h-4 w-4" />
            </button>;
          })}
        </div>
        {!activeAgent && available.length > 0 && <button type="button" className={toolbarButton} aria-expanded={batchOpen}
          onClick={() => setBatchOpen((open) => !open)}>
          {t("mcp.batchSync")}
          {deployAgents.length > 0 && <span className="rounded-full bg-accent-bg px-1.5 text-[11px] text-accent-light">{deployAgents.length}</span>}
          <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", batchOpen && "rotate-180")} />
        </button>}
      </div>
      {activeAgent && (client ? <section className="app-panel">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1">
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" title={client.path ?? undefined}>{client.path || t("mcp.customPathNeeded")}</span>
          <button className="app-button-ghost shrink-0" aria-expanded={pathForm === client.key} onClick={() => setPathForm(pathForm === client.key ? "" : client.key)}>
            <Settings2 className="h-4 w-4" />{t("mcp.configure")}
          </button>
          {presetButtons}
          {client.path && client.error && <p role="alert" className="w-full pb-1 text-[12px] text-red-600 dark:text-red-400">{client.error}</p>}
        </div>
        {pathForm === client.key && <ConfigPathForm key={JSON.stringify([client.key, client.path, client.format])} client={client} busy={busyAny}
          onSave={(request) => void change(request)} />}
      </section> : <p className="text-[13px] text-muted">{t("mcp.customPathNeeded")}</p>)}
      {!activeAgent && batchOpen && available.length > 0 && <section className="app-panel grid gap-3 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("mcp.batchTargets")}>
          <span className="text-[12px] font-medium text-muted">{t("mcp.batchTargets")}</span>
          <button className="app-button-sm rounded-full" aria-pressed={deployAgents.length === available.length}
            onClick={() => setTargetKeys(deployAgents.length === available.length ? [] : available.map((agent) => agent.key))}>{t("mcp.selectAll")}</button>
          {available.map((agent) => {
            const picked = deployAgents.includes(agent.key);
            return <button key={agent.key} type="button" aria-pressed={picked}
              className={cn("app-button-sm rounded-full", picked && "border-accent-border bg-accent-bg text-accent-dark dark:text-accent-light")}
              onClick={() => setTargetKeys((keys) => picked ? keys.filter((key) => key !== agent.key) : [...keys, agent.key])}>
              <AgentIcon agentKey={agent.key} className="h-5 w-5" />{agent.name}
            </button>;
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-2">{deployButtons}{presetButtons}</div>
      </section>}
      {selectedNames.length > 0 && <div className="app-panel flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="mr-1 text-[12px] font-medium text-secondary">{t("mcp.selectedCount", { count: selectedNames.length })}</span>
        <label className="mr-1 flex cursor-pointer items-center gap-1.5 text-[12px] text-secondary">
          <input type="checkbox" className="accent-accent" checked={allSelected} onChange={(event) => selectAll(event.target.checked)} />{t("mcp.selectAll")}
        </label>
        {deployButtons}
        <button className="app-button-sm" disabled={busyAny} onClick={() => void copyJson(selectedNames)}><Copy className="h-3.5 w-3.5" />{t("mcp.copyJson")}</button>
        <button className="app-button-ghost" onClick={() => setPicks([])}>{t("mcp.clearSelection")}</button>
      </div>}
      {!entries.length ? <p className="app-panel p-4 text-[13px] text-muted">{t(data.entries.length ? "mcp.noMatches" : "mcp.emptyLibrary")}</p>
        : <ul className={viewMode === "grid" ? "grid gap-3 sm:grid-cols-2 lg:grid-cols-3" : "app-panel divide-y divide-border-subtle overflow-hidden"}>
          {entries.map((entry) => {
            const onAction: AgentAction = (agent, status, importable, managedDirect) =>
              handleAgentDotClick(entry.name, agent, status, importable, managedDirect);
            return <McpEntryItem key={entry.name} entry={entry} grid={viewMode === "grid"} busy={busyAny} selected={picks.includes(entry.name)}
              canDelete={!data.agents.some((agent) => agent.servers.some((server) => server.name === entry.name && server.owners?.length))}
              onSelect={(checked) => setPicks((current) => checked ? [...current, entry.name] : current.filter((name) => name !== entry.name))}
              onOpen={() => setDetail({ name: entry.name })} onCopy={() => void copyJson([entry.name])} onDelete={() => setRemove(entry.name)}
              sync={client ? <ClientStatus name={entry.name} agent={client} busy={busyAny} onAction={onAction} />
                : <McpAgentDots entryName={entry.name} agents={available} activeAgentKey={detail?.name === entry.name ? detail.agentKey : undefined}
                  busy={busyAny} limit={viewMode === "grid" ? 8 : 10} onAgentClick={onAction} />}
              membership={selectedPreset && <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle px-2 py-1 text-[11px] font-medium text-muted"
                onClick={(event) => event.stopPropagation()}>
                <input type="checkbox" className="accent-accent" checked={entry.presets.includes(selectedPreset.id)} disabled={busyAny}
                  onChange={(event) => void change({ action: "membership", name: entry.name, preset: selectedPreset.id, include: event.target.checked })} />
                {t("mcp.inPreset")}
              </label>}
            />;
          })}
        </ul>}
      {client && !client.path && <ManualMcpConfig key={client.key} names={selectedNames} projectId={projectId} busy={busyAny} />}
      {clientConfigs.length > 0 && <section className="app-panel p-4">
        <h2 className="mb-2 text-[14px] font-semibold">{t("mcp.clientConfigs")}</h2>
        <ul className="divide-y divide-border-subtle">
          {clientConfigs.map((row) => <li key={row.name} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="min-w-0 flex-1 break-all text-[13px] font-medium">{row.name}</span>
            <McpStatusBadge status={row.status} />
            <button className="app-button-sm" disabled={!row.importable || busyAny} onClick={() => void importAgent(row.name)}>{t(row.importable ? "mcp.import" : "mcp.unsupported")}</button>
          </li>)}
        </ul>
      </section>}
    </>}
    {detailEntry && <DetailSheet open title={<span className="break-all">{detailEntry.name}</span>}
      description={detailEntry.description && <span className="break-words">{detailEntry.description}</span>}
      onClose={() => setDetail(null)} meta={<div className="flex flex-wrap items-center gap-2">
        <McpTransportBadge transport={detailEntry.transport} />
        {detailEntry.tags.map((item) => <span key={item} title={item} className={tagClass}>{item}</span>)}
        <button className="app-button-sm ml-auto" disabled={busyAny} onClick={() => void copyJson([detailEntry.name])}>
          <Copy className="h-3.5 w-3.5" />{t("mcp.copyJson")}
        </button>
      </div>}>
      <McpDetailContent key={detailEntry.name} name={detailEntry.name} projectId={projectId} agents={available} highlightedAgent={detail?.agentKey} busy={busyAny}
        onCopy={() => void copyJson([detailEntry.name])}
        onAction={(agent, status, importable, managedDirect) => handleAgentDotClick(detailEntry.name, agent, status, importable, managedDirect)}
        onSave={async (request) => {
          await run(request);
          setDetail((current) => current?.name === request.name ? null : current);
          toast.success(t("mcp.saved"));
        }} />
    </DetailSheet>}
    <ConfirmDialog open={Boolean(preview)} title={t("mcp.preview")} message={t("mcp.previewMessage")}
      details={preview?.result.operations.map((item) => `${data?.agents.find((agent) => agent.key === item.agent)?.name ?? item.agent} · ${item.name} · ${t(`mcp.outcome.${item.outcome}`)}`)}
      tone="warning" confirmLabel={t("mcp.apply")} lockWhileRunning onClose={() => setPreview(null)}
      onConfirm={async () => { if (preview) await change(preview.request); }} />
    <ConfirmDialog open={Boolean(remove)} title={t("mcp.delete")} message={t("mcp.deleteMessage", { name: remove })}
      onClose={() => setRemove("")} onConfirm={() => change({ action: "delete", name: remove })} />
    <ConfirmDialog open={Boolean(release)} title={t("mcp.release")} message={t("mcp.releaseMessage", {
      name: release?.name ?? "", agent: data?.agents.find((agent) => agent.key === release?.agent)?.name ?? release?.agent ?? "",
    })} tone="warning" confirmLabel={t("mcp.release")} lockWhileRunning
      onClose={() => setRelease(null)} onConfirm={async () => { if (release) await change({ action: "release", ...release }); }} />
    <ConfirmDialog open={undo} title={t("mcp.undo")} message={t("mcp.undoMessage")} tone="warning" confirmLabel={t("mcp.undo")}
      onClose={() => setUndo(false)} onConfirm={() => change({ action: "undo" })} />
  </div>;
}
