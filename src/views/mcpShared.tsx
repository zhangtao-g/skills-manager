/* eslint-disable react-refresh/only-export-components -- Shared MCP views and their UI helpers. */
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronUp, FolderOpen, Layers, Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { toast } from "sonner";
import { AgentIcon } from "../components/AgentIcon";
import i18n from "../i18n";
import { hasAgentIcon } from "../lib/agentIcons";
import {
  mcpFormats, mcpCodeClass, mcpError, mcpRequest,
  type McpAgent, type McpDetail, type McpFormat, type McpRequest, type McpServer, type McpSnapshot, type McpStatus, type McpTransport,
} from "../lib/mcp";
import { cn } from "../utils";

export function McpTabs({ skills, mcp, skillLabel, mcpLabel }: {
  skills: ReactNode; mcp: ReactNode; skillLabel: string; mcpLabel: string;
}) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const showMcp = params.get("view") === "mcp";
  const url = (mcp: boolean) => {
    const next = new URLSearchParams(params);
    if (mcp) next.set("view", "mcp");
    else next.delete("view");
    return next.size ? `?${next.toString()}` : "?";
  };
  return <>
    <nav className="app-segmented app-toolbar-segmented w-fit" aria-label={t("mcp.sectionNavigation")}>
      <Link to={url(false)} aria-current={!showMcp ? "page" : undefined} className={cn("app-segmented-button inline-flex items-center gap-1.5", !showMcp && "app-segmented-button-active")}>
        <Layers className="h-4 w-4" />{skillLabel}
      </Link>
      <Link to={url(true)} aria-current={showMcp ? "page" : undefined} className={cn("app-segmented-button inline-flex items-center gap-1.5", showMcp && "app-segmented-button-active")}>
        <Plug className="h-4 w-4" />{mcpLabel}
      </Link>
    </nav>
    {showMcp ? mcp : skills}
  </>;
}

export function isVisibleMcpAgent(agent: McpAgent): boolean {
  const skillDirectory = agent.key.startsWith("local_") && agent.key.endsWith("_skills");
  return !skillDirectory || Boolean(agent.path?.trim()) || agent.servers.some((server) => server.status !== "absent");
}

export function canConfigureMcpAgent(agent: McpAgent): boolean {
  return Boolean(agent.path?.trim() && !agent.error);
}

const activeMcpStatuses = new Set<McpStatus>(["managed", "external", "outdated", "conflict", "changed"]);
const issueMcpStatuses = new Set<McpStatus>(["conflict", "changed", "outdated"]);

export function isMcpIssueStatus(status: McpStatus): boolean {
  return issueMcpStatuses.has(status);
}

export function countActiveAgentMcps(agent: McpAgent): number {
  return agent.servers.filter(({ status }) => activeMcpStatuses.has(status)).length;
}

export function countAgentMcpIssues(agent: McpAgent): number {
  return agent.servers.filter(({ status }) => isMcpIssueStatus(status)).length;
}

export function countSyncedMcpEntries(snapshot: McpSnapshot): number {
  const activeNames = new Set(snapshot.agents.filter(isVisibleMcpAgent).flatMap((agent) =>
    agent.servers.filter(({ status }) => activeMcpStatuses.has(status)).map(({ name }) => name)
  ));
  return snapshot.entries.filter(({ name }) => activeNames.has(name)).length;
}

export function countMcpEntryCoverage(entryName: string, agents: McpAgent[]): number {
  return agents.filter(isVisibleMcpAgent).filter(canConfigureMcpAgent).filter((agent) =>
    agent.servers.some(({ name, status }) => name === entryName && activeMcpStatuses.has(status))
  ).length;
}

const neutralBadge = "border border-border-subtle bg-surface-hover text-muted";
const dangerBadge = "border border-red-500/25 bg-red-500/10 text-red-600 dark:text-red-400";
const statusBadges: Record<McpStatus, string> = {
  managed: "border border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  external: "border border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400",
  outdated: "border border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  conflict: dangerBadge,
  changed: dangerBadge,
  disabled: neutralBadge,
  missing: neutralBadge,
  absent: neutralBadge,
};

export function mcpStatusBadgeClass(status: McpStatus): string {
  return statusBadges[status];
}

export function McpStatusBadge({ status }: { status: McpStatus }) {
  const { t } = useTranslation();
  return <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium", mcpStatusBadgeClass(status))}>
    {t(`mcp.status.${status}`)}
  </span>;
}

const transportLabels: Record<McpTransport, string> = { stdio: "stdio", http: "Streamable HTTP", sse: "SSE" };

export function McpTransportBadge({ transport }: { transport: McpTransport }) {
  return <span className="inline-flex shrink-0 rounded-full border border-border-subtle bg-bg-secondary px-2 py-0.5 text-[11px] font-medium text-tertiary">
    {transportLabels[transport]}
  </span>;
}

type McpAgentAction = "enable" | "adopt" | "sync" | "disable" | "release" | "inspect";
export function getMcpAgentAction(status: McpStatus, importable: boolean, managedDirect: boolean): McpAgentAction {
  switch (status) {
    case "managed":
      return managedDirect ? "disable" : "inspect";
    case "external":
    case "disabled":
      return importable ? "adopt" : "inspect";
    case "outdated":
      return "sync";
    case "absent":
    case "missing":
      return "enable";
    case "changed":
      return "release";
    case "conflict":
      return "inspect";
  }
}

const actionHints: Record<McpAgentAction, string> = {
  enable: "mcp.clickToEnable",
  adopt: "mcp.clickToAdopt",
  sync: "mcp.clickToSync",
  disable: "mcp.clickToDisable",
  release: "mcp.clickToRelease",
  inspect: "mcp.clickToInspect",
};

const absentDot = "opacity-40 hover:opacity-85 bg-surface-hover";
const dangerDot = "ring-1 ring-red-500/70 bg-red-500/10";
const statusDots: Record<McpStatus, string> = {
  managed: "ring-1 ring-emerald-500/70 bg-emerald-500/10",
  external: "ring-1 ring-sky-500/70 bg-sky-500/10",
  outdated: "ring-1 ring-amber-500/70 bg-amber-500/10",
  conflict: dangerDot,
  changed: dangerDot,
  disabled: "opacity-60 ring-1 ring-border bg-surface-hover",
  absent: absentDot,
  missing: absentDot,
};

export function McpAgentDots({ entryName, agents, activeAgentKey, busy, limit = 8, onAgentClick }: {
  entryName: string; agents: McpAgent[]; activeAgentKey?: string; busy?: boolean; limit?: number;
  onAgentClick: (agent: McpAgent, status: McpStatus, importable: boolean, managedDirect: boolean) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const dots = agents.filter(isVisibleMcpAgent).filter(canConfigureMcpAgent).map((agent) => {
    const server = agent.servers.find((item) => item.name === entryName);
    const status = server?.status ?? "absent";
    return { agent, status, server, present: status !== "absent" && status !== "missing" };
  });
  dots.sort((a, b) => Number(b.present) - Number(a.present));
  const present = dots.filter((dot) => dot.present).length;
  const hiddenCount = dots.length - limit;
  const coverage = t("mcp.agentCoverage", { present, total: dots.length });

  return <div className="flex flex-wrap items-center gap-1.5">
    {(expanded ? dots : dots.slice(0, limit)).map(({ agent, status, server }) => {
      const importable = server?.importable ?? false;
      const managedDirect = server?.owners?.includes("direct") ?? false;
      const hint = t(actionHints[getMcpAgentAction(status, importable, managedDirect)]);
      const title = [agent.name, t(`mcp.status.${status}`), hint].join(" · ");
      const initials = agent.name.trim().split(/\s+/).slice(0, 2);
      const fallback = (initials.length > 1 ? initials.map((word) => word[0]).join("") : (initials[0] || agent.key).slice(0, 2)).toUpperCase();
      return <button key={agent.key} type="button" title={title} aria-label={title} disabled={busy}
        className={cn(
          "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-semibold text-secondary transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed",
          statusDots[status],
          activeAgentKey === agent.key && "outline outline-2 outline-offset-2 outline-accent",
        )}
        onClick={(event) => {
          event.stopPropagation();
          onAgentClick(agent, status, importable, managedDirect);
        }}>
        {hasAgentIcon(agent.key) ? <AgentIcon agentKey={agent.key} className="h-full w-full rounded-md border-0 bg-transparent" fallback={fallback} /> : fallback}
      </button>;
    })}
    {hiddenCount > 0 && <button type="button" className="app-icon-button h-6 w-auto min-w-6 bg-surface-hover px-1 font-mono text-[11px]"
      title={t(expanded ? "common.collapse" : "common.expandAll")} aria-label={t(expanded ? "common.collapse" : "common.expandAll")}
      aria-expanded={expanded} onClick={(event) => { event.stopPropagation(); setExpanded((value) => !value); }}>
      {expanded ? <ChevronUp className="h-3 w-3" /> : `+${hiddenCount}`}
    </button>}
    <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted" title={coverage} aria-label={coverage}>{present}/{dots.length}</span>
  </div>;
}

async function writeMcpClipboard(text: string) {
  try {
    await writeText(text);
  } catch (error) {
    if (!navigator.clipboard?.writeText) throw error;
    await navigator.clipboard.writeText(text);
  }
}

export async function copyMcpText(text: string) {
  try {
    await writeMcpClipboard(text);
    toast.success(i18n.t("mcp.copied"));
  } catch (error) {
    toast.error(i18n.t("mcp.copyFailed"), { description: mcpError(error) });
  }
}

export async function copyMcpJson(names: string[], projectId?: string) {
  if (!names.length) return;
  try {
    const { text } = await mcpRequest<{ text: string }>({ action: "render", names, format: "standard" }, projectId);
    await writeMcpClipboard(text);
    toast.success(i18n.t(names.length === 1 ? "mcp.copiedJson" : "mcp.copiedAll", { count: names.length }));
  } catch (error) {
    toast.error(i18n.t("mcp.copyFailed"), { description: mcpError(error) });
  }
}

export function McpFilePicker({ filename, accept, disabled, onPick }: {
  filename?: string; accept: string; disabled?: boolean; onPick: (file: File) => void;
}) {
  const { t } = useTranslation();
  const filenameId = useId();
  const displayName = filename || t("mcp.noFileChosen");

  return <div className="flex min-w-0 items-center gap-3">
    <label className={cn("app-file-trigger", disabled && "cursor-not-allowed opacity-50")}>
      <FolderOpen className="h-4 w-4" />{t("mcp.chooseFile")}
      <input type="file" className="sr-only" accept={accept} disabled={disabled} aria-describedby={filenameId}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onPick(file);
          event.target.value = "";
        }} />
    </label>
    <span id={filenameId} title={displayName} className="min-w-0 truncate text-[12px] text-muted">{displayName}</span>
  </div>;
}

export function McpFormatSelect({ value, onChange }: { value: McpFormat; onChange: (value: McpFormat) => void }) {
  return <select className="app-input w-full" value={value} onChange={(event) => onChange(event.target.value as McpFormat)}>
    {mcpFormats.map((format) => <option key={format.value} value={format.value}>{format.label}</option>)}
  </select>;
}

export function McpEditor({ initialName, detail, update, busy, embedded = false, onSave }: {
  initialName: string; detail: McpDetail; update: boolean; busy: boolean; embedded?: boolean;
  onSave: (request: Extract<McpRequest, { action: "save" }>) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(detail.description);
  const [tags, setTags] = useState(detail.tags.join(", "));
  const [transport, setTransport] = useState(detail.server.transport);
  const [command, setCommand] = useState(detail.server.command ?? "");
  const [args, setArgs] = useState(JSON.stringify(detail.server.args ?? [], null, 2));
  const [url, setUrl] = useState(detail.server.url ?? "");
  const [advanced, setAdvanced] = useState(JSON.stringify(
    Object.fromEntries(Object.entries(detail.server).filter(([key]) => !["transport", "command", "args", "url"].includes(key))), null, 2,
  ));
  const [validation, setValidation] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setValidation("");
    let server: McpServer;
    try {
      const options = JSON.parse(advanced);
      if (!options || Array.isArray(options) || typeof options !== "object") throw new Error(t("mcp.objectRequired"));
      if (transport === "stdio") {
        const parsedArgs: unknown = JSON.parse(args);
        if (!Array.isArray(parsedArgs) || !parsedArgs.every((arg) => typeof arg === "string")) throw new Error(t("mcp.argsRequired"));
        server = { ...options, transport, command: command.trim(), args: parsedArgs };
      } else {
        server = { ...options, transport, url: url.trim() };
      }
    } catch (error) {
      setValidation(mcpError(error));
      return;
    }
    await onSave({ action: "save", name: name.trim(), description: description.trim(), tags: tags.split(/[,，]/), update, server }).catch(() => undefined);
  };
  return <form className={cn("grid gap-3", !embedded && "app-panel p-4")} onSubmit={submit}>
    <h2 className="text-[14px] font-semibold">{t(embedded ? "mcp.configurationEditor" : update ? "mcp.edit" : "mcp.add")}</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1 text-[13px]">{t("mcp.name")}
        <input className="app-input w-full disabled:opacity-60" required maxLength={200} disabled={update} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("mcp.transport")}
        <select className="app-input w-full" value={transport} onChange={(event) => {
          const next = event.target.value as McpServer["transport"];
          if ((next === "stdio") !== (transport === "stdio")) setAdvanced("{}");
          setTransport(next);
        }}>
          {Object.entries(transportLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {transport === "stdio" ? <>
      <label className="grid gap-1 text-[13px]">{t("mcp.command")}
        <input className="app-input w-full" required value={command} onChange={(event) => setCommand(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("mcp.args")}
        <textarea className={mcpCodeClass} rows={3} spellCheck={false} value={args} onChange={(event) => setArgs(event.target.value)} />
      </label>
    </> : <label className="grid gap-1 text-[13px]">{t("mcp.url")}
      <input className="app-input w-full" required value={url} onChange={(event) => setUrl(event.target.value)} />
    </label>}
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1 text-[13px]">{t("mcp.description")}
        <input className="app-input w-full" value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("mcp.tags")}
        <input className="app-input w-full" value={tags} onChange={(event) => setTags(event.target.value)} placeholder={t("mcp.tagsPlaceholder")} />
      </label>
    </div>
    <details open={advanced.trim() !== "{}" || undefined}>
      <summary className="cursor-pointer text-[13px] font-medium">{t("mcp.advanced")}</summary>
      <label className="mt-2 grid gap-1 text-[13px] text-muted">
        {t(transport === "stdio" ? "mcp.stdioOptions" : "mcp.httpOptions")}
        <textarea className={mcpCodeClass} rows={4} spellCheck={false} value={advanced} onChange={(event) => setAdvanced(event.target.value)} />
      </label>
    </details>
    {validation && <p role="alert" className="text-[13px] text-red-500">{validation}</p>}
    <div className="flex justify-end"><button className="app-button-primary-sm" disabled={busy}>{t("mcp.save")}</button></div>
  </form>;
}
