import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Download, Plug, Plus, RefreshCw, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AgentIcon } from "../components/AgentIcon";
import { StatusBanner } from "../components/StatusBanner";
import { emptyMcpDetail, mcpCodeClass, mcpError, mcpRegistry, type McpDetail, type McpFormat, type McpImport, type McpServer, type RegistryServer } from "../lib/mcp";
import { useMcpMutation, useMcpSnapshot } from "../hooks/useMcp";
import { isVisibleMcpAgent, McpEditor, McpFilePicker, McpFormatSelect, McpStatusBadge } from "./mcpShared";
import { cn } from "../utils";

type Source = "client" | "file" | "manual" | "registry";

function registryDefaults(item: RegistryServer): McpServer | undefined {
  for (const remote of item.remotes ?? []) {
    if (!["streamable-http", "sse"].includes(remote.type) || !/^https?:\/\//i.test(remote.url)) continue;
    const headers = Object.fromEntries((remote.headers ?? []).map((header) => [header.name, header.value ?? ""]));
    return { transport: remote.type === "sse" ? "sse" : "http", url: remote.url, headers };
  }
  for (const pkg of item.packages ?? []) {
    if (pkg.transport.type !== "stdio" || pkg.runtimeArguments?.length || pkg.packageArguments?.length) continue;
    if (pkg.registryType !== "npm" && pkg.registryType !== "pypi") continue;
    const validIdentifier = /^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*$/i.test(pkg.identifier);
    if (!validIdentifier || (pkg.version && !/^[\w.+-]+$/.test(pkg.version))) continue;
    const version = pkg.version ? (pkg.registryType === "npm" ? "@" : "==") + pkg.version : "";
    const env = Object.fromEntries((pkg.environmentVariables ?? []).map((item) => [item.name, item.value ?? ""]));
    return pkg.registryType === "npm"
      ? { transport: "stdio", command: "npx", args: ["-y", pkg.identifier + version], env }
      : { transport: "stdio", command: "uvx", args: [pkg.identifier + version], env };
  }
}

export function McpInstall() {
  const { t } = useTranslation();
  const { data, error, refresh } = useMcpSnapshot();
  const { busy, run } = useMcpMutation(undefined, refresh);
  const [source, setSource] = useState<Source>("client");
  const [format, setFormat] = useState<McpFormat>("standard");
  const [text, setText] = useState("");
  const [filename, setFilename] = useState("");
  const [readingFile, setReadingFile] = useState(false);
  const [selection, setSelection] = useState("");
  const [query, setQuery] = useState("");
  const [searchedQuery, setSearchedQuery] = useState("");
  const [cursor, setCursor] = useState<string>();
  const [results, setResults] = useState<RegistryServer[] | null>(null);
  const [registryError, setRegistryError] = useState("");
  const [registryBusy, setRegistryBusy] = useState(false);
  const [editor, setEditor] = useState<{ name: string; detail: McpDetail } | null>(null);
  const agents = data?.agents.filter(isVisibleMcpAgent) ?? [];
  const agent = agents.find((client) => client.key === selection);
  const rows = (agent ? [agent] : agents).flatMap((client) => client.servers.filter((item) => !["absent", "missing"].includes(item.status)).map((item) => ({ ...item, client })));
  const importClients = [...new Set(rows.filter((row) => row.importable).map((row) => row.client.key))];

  const handleImport = async (response: Promise<McpImport>) => {
    const result = await response.catch(() => null);
    if (!result) return;
    toast.success(t("mcp.importResult", { added: result.added.length, skipped: result.skipped.length }));
    if (result.unsupported?.length) toast.warning(t("mcp.unsupportedList", { names: result.unsupported.join(", ") }));
  };

  const readConfigFile = async (file: File) => {
    setFilename(file.name);
    setText("");
    setReadingFile(true);
    try {
      const content = await file.text();
      if (/\.toml$/i.test(file.name)) setFormat("codex");
      else if (/\.ya?ml$/i.test(file.name)) setFormat("hermes");
      else if (/\.jsonc?$/i.test(file.name)) setFormat((current) => current === "codex" || current === "hermes" ? "standard" : current);
      setText(content);
    } catch (error) {
      toast.error(mcpError(error));
    } finally {
      setReadingFile(false);
    }
  };

  const loadRegistry = async (event?: FormEvent, more = false) => {
    event?.preventDefault();
    if (registryBusy) return;
    setRegistryBusy(true);
    setRegistryError("");
    const term = more ? searchedQuery : query;
    try {
      const response = await mcpRegistry(term, more ? cursor : undefined);
      const servers = response.servers.map((entry) => entry.server);
      setResults(more ? [...(results ?? []), ...servers] : servers);
      setCursor(response.metadata.nextCursor);
      setSearchedQuery(term);
    } catch (error) {
      setRegistryError(mcpError(error));
    } finally {
      setRegistryBusy(false);
    }
  };

  return <div className="app-page gap-4">
    <header className="app-page-header flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="app-page-title flex items-center gap-2"><Download className="h-5 w-5 text-accent-light" />{t("mcp.install")}</h1>
        <p className="app-page-subtitle">{t("mcp.installSubtitle")}</p>
      </div>
      <Link className="app-toolbar-button app-toolbar-button-secondary" to="/mcp"><Plug className="h-4 w-4" />{t("mcp.library")}</Link>
    </header>
    <nav className="app-segmented app-toolbar-segmented w-fit max-w-full overflow-x-auto" aria-label={t("mcp.sources")}>
      {(["client", "file", "manual", "registry"] as const).map((item) => <button key={item} type="button" aria-pressed={item === source}
        className={cn("app-segmented-button inline-flex items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent", item === source && "app-segmented-button-active")}
        onClick={() => { setSource(item); setEditor(null); }}>{t(`mcp.source.${item}`)}</button>)}
    </nav>
    {source === "client" && <section className="app-panel grid gap-3 p-4">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-[220px] flex-1 gap-1 text-[13px]">{t("mcp.client")}
          <select className="app-input w-full" value={agent?.key ?? ""} onChange={(event) => setSelection(event.target.value)}>
            <option value="">{t("mcp.allClients")}</option>
            {agents.map((agent) => <option key={agent.key} value={agent.key}>{agent.name}</option>)}
          </select>
        </label>
        <button className="app-toolbar-button app-toolbar-button-secondary disabled:opacity-50" onClick={() => void refresh()} disabled={busy}><RefreshCw className="h-4 w-4" />{t("mcp.refresh")}</button>
        <button className="app-toolbar-button app-toolbar-button-primary disabled:opacity-50" disabled={busy || !importClients.length}
          onClick={() => void handleImport(run<McpImport>({ action: "import_clients", agents: importClients }))}>
          {t("mcp.importClients")}
        </button>
      </div>
      {error && <StatusBanner title={t("mcp.readError")} description={error} tone="danger" />}
      {data && rows.length === 0 && <p className="text-[13px] text-muted">{t("mcp.noClientEntries")}</p>}
      {!data && !error && <p role="status" className="text-[13px] text-muted">{t("mcp.loading")}</p>}
      {agent?.path && agent.error && <p role="alert" className="text-[13px] text-red-600 dark:text-red-400">{agent.error}</p>}
      <ul className="divide-y divide-border-subtle">
        {rows.map((row) => {
          const exists = data?.entries.some((entry) => entry.name === row.name);
          return <li key={`${row.client.key}:${row.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
            <AgentIcon agentKey={row.client.key} className="h-7 w-7" />
            <div className="min-w-0 flex-1">
              <p className="break-all text-[13px] font-medium">{row.name}</p>
              <p className="text-[12px] text-muted">{row.client.name}</p>
            </div>
            <McpStatusBadge status={row.status} />
            <button className="app-button-sm" disabled={busy || exists || !row.importable}
              onClick={() => void handleImport(run<McpImport>({ action: "import_agent", agent: row.client.key, name: row.name }))}>
              {t(exists ? "mcp.alreadyInLibrary" : row.importable ? "mcp.import" : "mcp.unsupported")}
            </button>
          </li>;
        })}
      </ul>
    </section>}
    {source === "file" && <form className="app-panel grid gap-3 p-4" onSubmit={(event) => {
      event.preventDefault();
      if (busy || readingFile || !text.trim()) return;
      void handleImport(run<McpImport>({ action: "import_text", text, format }));
    }}>
      <label className="grid gap-1 text-[13px]">{t("mcp.format")}<McpFormatSelect value={format} onChange={setFormat} /></label>
      <McpFilePicker filename={filename} accept=".json,.jsonc,.toml,.yaml,.yml,.mcp" disabled={busy || readingFile}
        onPick={(file) => void readConfigFile(file)} />
      <label className="grid gap-1 text-[13px]">{t("mcp.pasteConfig")}
        <textarea className={mcpCodeClass} rows={10} spellCheck={false} required disabled={readingFile} value={text} onChange={(event) => setText(event.target.value)} />
      </label>
      <div><button className="app-button-primary-sm" disabled={busy || readingFile || !text.trim()}>{t("mcp.import")}</button></div>
    </form>}
    {source === "manual" && <McpEditor key={editor?.name ?? "new"} initialName={editor?.name ?? ""} detail={editor?.detail ?? emptyMcpDetail}
      update={false} busy={busy} onSave={async (request) => {
        await run(request);
        setEditor(null);
        setSource("client");
        toast.success(t("mcp.saved"));
      }} />}
    {source === "registry" && <section className="app-panel grid gap-3 p-4">
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void loadRegistry(event)}>
        <label className="grid min-w-[220px] flex-1 gap-1 text-[13px]">{t("mcp.registrySearch")}
          <input className="app-input w-full" type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button className="app-toolbar-button app-toolbar-button-primary disabled:opacity-50" disabled={registryBusy}><Search className="h-4 w-4" />{t("mcp.search")}</button>
      </form>
      {registryError && <StatusBanner title={t("mcp.readError")} description={registryError} tone="danger" />}
      {registryBusy && <p className="text-[13px] text-muted" role="status">{t("mcp.loading")}</p>}
      {results?.length === 0 && <p className="text-[13px] text-muted">{t("mcp.noMatches")}</p>}
      <ul className="divide-y divide-border-subtle">
        {results?.map((item, index) => {
          const server = registryDefaults(item);
          const sourceUrl = item.repository?.url;
          return <li key={`${item.name}@${item.version}:${index}`} className="flex items-start justify-between gap-4 py-3">
            <div className="min-w-0">
              <h2 className="break-all text-[13px] font-medium">{item.title ?? item.name}</h2>
              <p className="mt-1 text-[12px] text-muted">{item.description}</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-1">
              {sourceUrl && /^https?:\/\//i.test(sourceUrl) && <button className="app-button-sm" onClick={() => void openUrl(sourceUrl).catch((error) => toast.error(mcpError(error)))}>{t("mcp.registrySource")}</button>}
              <button className="app-button-sm" disabled={!server} onClick={() => {
                if (server) {
                  setEditor({ name: item.name, detail: { server, description: item.description, tags: [] } });
                  setSource("manual");
                }
              }}><Plus className="h-4 w-4" />{t(server ? "mcp.configure" : "mcp.unsupported")}</button>
            </div>
          </li>;
        })}
      </ul>
      {cursor && <div><button className="app-button-sm" disabled={registryBusy} onClick={() => void loadRegistry(undefined, true)}>{t("mcp.more")}</button></div>}
    </section>}
  </div>;
}
