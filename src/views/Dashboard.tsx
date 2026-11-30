import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertTriangle, ArrowRight, Bot, CheckCircle2, Download, Layers, Plug, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentControlSetupCard } from "../components/AgentControlSetupCard";
import { AgentIcon } from "../components/AgentIcon";
import { StatusBanner } from "../components/StatusBanner";
import { useApp } from "../context/AppContext";
import { useMcpSnapshot } from "../hooks/useMcp";
import { cn } from "../utils";
import {
  canConfigureMcpAgent, countActiveAgentMcps, countAgentMcpIssues, countMcpEntryCoverage,
  countSyncedMcpEntries, isMcpIssueStatus, isVisibleMcpAgent, McpTransportBadge,
} from "./mcpShared";
import { CODING_WORKSPACE_CONFIG, LOBSTER_WORKSPACE_CONFIG } from "./workspaceConfigs";

const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-accent";
const countPill = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums";
const skillTone = "bg-surface-hover text-secondary";
const mcpTone = "bg-sky-500/10 text-sky-600 dark:text-sky-400";
const warningTone = "bg-amber-500/10 text-amber-600 dark:text-amber-400";
const healthyTone = "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
const sectionLink = `inline-flex shrink-0 items-center gap-1 rounded-md text-[12px] font-medium text-muted hover:text-primary ${focusRing}`;
const rowClass = `flex w-full min-w-0 items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover focus-visible:ring-inset ${focusRing}`;

function SyncProgress({ synced, total, fill, attention }: { synced: number; total: number; fill: string; attention?: string }) {
  const { t } = useTranslation();
  return (
    <span className="block space-y-1.5">
      <span className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-[12px] text-muted">{t("dashboard.syncedProgress", { synced, total })}</span>
        {attention && <span className={cn(countPill, warningTone)}>{attention}</span>}
      </span>
      <span aria-hidden="true" className="block h-1.5 overflow-hidden rounded-full bg-surface-hover">
        <span className={cn("block h-full rounded-full", fill)} style={{ width: `${total ? synced / total * 100 : 0}%` }} />
      </span>
    </span>
  );
}

export function Dashboard() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tools, projects, managedSkills, openSkillDetailById } = useApp();
  const { data: mcpSnapshot, error: mcpError, refresh: refreshMcp } = useMcpSnapshot();

  const enabledAgents = useMemo(() => tools.filter((tool) => tool.installed && tool.enabled), [tools]);
  const agentNames = useMemo(() => new Map(tools.map((tool) => [tool.key, tool.display_name])), [tools]);
  const skillCountsByAgent = useMemo(() => new Map(enabledAgents.map((tool) => [
    tool.key, managedSkills.filter((skill) => skill.targets.some((target) => target.tool === tool.key)).length,
  ])), [enabledAgents, managedSkills]);

  const totalSkills = managedSkills.length;
  const syncedSkills = useMemo(() => managedSkills.filter((skill) => skill.targets.length > 0).length, [managedSkills]);
  const recentSkills = useMemo(
    () => [...managedSkills].sort((a, b) => b.updated_at - a.updated_at).slice(0, 5),
    [managedSkills],
  );
  const divergedCount = projects.filter((project) => project.sync_health.diverged > 0).length;

  const totalMcps = mcpSnapshot?.entries.length ?? 0;
  const { autoMcpAgents, mcpCountsByAgent, totalMcpIssues, syncedMcps, mcpOverview } = useMemo(() => {
    const visibleAgents = mcpSnapshot?.agents.filter(isVisibleMcpAgent) ?? [];
    const autoMcpAgents = visibleAgents.filter(canConfigureMcpAgent);
    const mcpCountsByAgent = new Map(visibleAgents.map((agent) => [
      agent.key, { active: countActiveAgentMcps(agent), issues: countAgentMcpIssues(agent) },
    ]));
    const totalMcpIssues = [...mcpCountsByAgent.values()].reduce((total, agent) => total + agent.issues, 0);
    const namesWithIssues = new Set(visibleAgents.flatMap((agent) => agent.servers
      .filter(({ status }) => isMcpIssueStatus(status))
      .map(({ name }) => name)));
    const mcpOverview = (mcpSnapshot?.entries ?? []).map((entry) => ({
      entry,
      coverage: countMcpEntryCoverage(entry.name, visibleAgents),
      hasIssues: namesWithIssues.has(entry.name),
    })).sort((a, b) => Number(b.hasIssues) - Number(a.hasIssues)
      || b.coverage - a.coverage
      || a.entry.name.localeCompare(b.entry.name)).slice(0, 6);
    const syncedMcps = mcpSnapshot ? countSyncedMcpEntries(mcpSnapshot) : 0;
    return { autoMcpAgents, mcpCountsByAgent, totalMcpIssues, syncedMcps, mcpOverview };
  }, [mcpSnapshot]);

  const stats = [
    {
      title: t("dashboard.librarySkills"),
      value: totalSkills,
      icon: Layers,
      tone: "bg-accent-bg text-accent-light",
      path: "/my-skills",
      footer: <SyncProgress synced={syncedSkills} total={totalSkills} fill="bg-accent" />,
    },
    {
      title: t("dashboard.libraryMcps"),
      value: totalMcps,
      icon: Plug,
      tone: mcpTone,
      path: "/mcp",
      footer: (
        <SyncProgress synced={syncedMcps} total={totalMcps} fill="bg-sky-500"
          attention={totalMcpIssues > 0 ? t("dashboard.mcpAttention", { count: totalMcpIssues }) : undefined} />
      ),
    },
    {
      title: t("dashboard.connectedAgents"),
      value: enabledAgents.length,
      icon: Bot,
      tone: healthyTone,
      path: CODING_WORKSPACE_CONFIG.basePath,
      footer: <span className="text-[12px] text-muted">{t("dashboard.mcpAutoAgents", { count: autoMcpAgents.length })}</span>,
    },
    {
      title: t("dashboard.projectsHealth"),
      value: projects.length,
      icon: divergedCount > 0 ? AlertTriangle : CheckCircle2,
      tone: divergedCount > 0 ? warningTone : healthyTone,
      path: "/my-skills",
      footer: (
        <span className={cn("text-[12px]", divergedCount > 0 ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400")}>
          {divergedCount > 0 ? t("dashboard.divergedProjects", { count: divergedCount }) : t("dashboard.allSynced")}
        </span>
      ),
    },
  ];

  return (
    <div className="app-page">
      <header className="app-page-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="app-page-title">{t("dashboard.greeting")}</h1>
          <p className="app-page-subtitle">
            {t("dashboard.summaryWithMcp", {
              skills: totalSkills, mcps: totalMcps, agents: enabledAgents.length, projects: projects.length,
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/install?tab=local" className={cn("app-toolbar-button app-toolbar-button-primary", focusRing)}>
            <Download className="h-4 w-4" aria-hidden="true" />{t("dashboard.scanImport")}
          </Link>
          <Link to="/install" className={cn("app-toolbar-button app-toolbar-button-secondary", focusRing)}>
            <Plus className="h-4 w-4" aria-hidden="true" />{t("dashboard.installNew")}
          </Link>
          <Link to="/install?view=mcp" className={cn("app-toolbar-button app-toolbar-button-secondary", focusRing)}>
            <Plug className="h-4 w-4" aria-hidden="true" />{t("mcp.install")}
          </Link>
        </div>
      </header>

      <AgentControlSetupCard />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map(({ title, value, icon: Icon, tone, path, footer }) => (
          <button key={title} type="button" onClick={() => navigate(path)}
            className={cn("app-panel flex min-w-0 cursor-pointer flex-col gap-2.5 p-4 text-left transition-colors hover:border-border", focusRing)}>
            <span className="flex w-full items-start justify-between gap-2">
              <span className="min-w-0">
                <span className="mb-1 block text-[13px] font-medium text-secondary">{title}</span>
                <span className="block text-[17px] font-semibold leading-none text-primary tabular-nums">{value}</span>
              </span>
              <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-md", tone)}>
                <Icon className="h-4 w-4" aria-hidden="true" />
              </span>
            </span>
            <span className="mt-auto block w-full">{footer}</span>
          </button>
        ))}
      </div>

      <section aria-labelledby="dashboard-agent-overview">
        <div className="mb-2.5 flex items-center justify-between gap-3">
          <h2 id="dashboard-agent-overview" className="app-section-title">{t("dashboard.agentOverview")}</h2>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={cn(countPill, skillTone)}><Layers className="h-3 w-3" aria-hidden="true" />{t("dashboard.skillCountLabel")}</span>
            <span className={cn(countPill, mcpTone)}><Plug className="h-3 w-3" aria-hidden="true" />{t("dashboard.mcpCountLabel")}</span>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
          {enabledAgents.map((tool) => {
            const skillCount = skillCountsByAgent.get(tool.key) ?? 0;
            const { active: mcpCount = 0, issues: mcpIssues = 0 } = mcpCountsByAgent.get(tool.key) ?? {};
            const basePath = tool.category === "lobster" ? LOBSTER_WORKSPACE_CONFIG.basePath : CODING_WORKSPACE_CONFIG.basePath;
            const agentPath = `${basePath}/${tool.key}`;
            const skillLabel = `${tool.display_name} · ${t("sidebar.agentSkillCount", { count: skillCount })}`;
            const mcpLabel = `${tool.display_name} · ${t("sidebar.agentMcpCount", { count: mcpCount })}`;
            const issueLabel = t("dashboard.mcpAttention", { count: mcpIssues });
            return (
              <div key={tool.key} className="app-panel min-w-0 p-3 transition-colors hover:border-border">
                <div className="flex min-w-0 items-center gap-2">
                  <AgentIcon agentKey={tool.key} displayName={tool.display_name} className="h-6 w-6 rounded-md border border-border-subtle" />
                  <span title={tool.display_name} className="min-w-0 flex-1 truncate text-[13px] font-medium text-primary">{tool.display_name}</span>
                  {mcpIssues > 0 && <span role="img" title={issueLabel} aria-label={issueLabel} className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Link to={agentPath} aria-label={skillLabel} title={skillLabel}
                    className={cn(countPill, skillTone, "transition-colors hover:bg-surface-active", focusRing)}>
                    <Layers className="h-3 w-3" aria-hidden="true" />{skillCount}
                  </Link>
                  <Link to={`${agentPath}?view=mcp`} aria-label={mcpLabel} title={mcpLabel}
                    className={cn(countPill, mcpTone, "transition-colors hover:bg-sky-500/20", focusRing)}>
                    <Plug className="h-3 w-3" aria-hidden="true" />{mcpCount}
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section aria-labelledby="dashboard-recent-skills" className="min-w-0">
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <h2 id="dashboard-recent-skills" className="app-section-title">{t("dashboard.recentActivity")}</h2>
            <Link to="/my-skills" className={sectionLink}>{t("dashboard.viewAll")}<ArrowRight className="h-3 w-3" aria-hidden="true" /></Link>
          </div>
          {recentSkills.length > 0 ? (
            <ul className="app-panel divide-y divide-border-subtle overflow-hidden">
              {recentSkills.map((skill) => {
                const syncedAgents = [...new Set(skill.targets.map((target) => target.tool))];
                const syncedAgentNames = syncedAgents.map((key) => agentNames.get(key) ?? key).join(", ");
                const syncLabel = syncedAgents.length > 0
                  ? `${t("dashboard.synced")} (${syncedAgents.length}) · ${syncedAgentNames}`
                  : t("dashboard.notSynced");
                return (
                  <li key={skill.id}>
                    <button type="button" className={rowClass} onClick={() => {
                      openSkillDetailById(skill.id);
                      navigate("/my-skills");
                    }}>
                      <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent-bg text-[13px] font-semibold text-accent-light">
                        {skill.name.charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span title={skill.name} className="truncate text-[13px] font-medium text-primary">{skill.name}</span>
                          <span className={cn(countPill, skillTone)}>{skill.source_type}</span>
                        </span>
                        <span title={syncLabel} className="block truncate text-[12px] text-muted">{syncLabel}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="app-panel p-4 text-[13px] text-muted">{t("addFromLibrary.emptyLibrary")}</p>}
        </section>

        <section aria-labelledby="dashboard-mcp-overview" className="min-w-0">
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <h2 id="dashboard-mcp-overview" className="app-section-title">{t("dashboard.mcpOverview")}</h2>
            <Link to="/mcp" className={sectionLink}>{t("dashboard.viewAll")}<ArrowRight className="h-3 w-3" aria-hidden="true" /></Link>
          </div>
          {mcpError && <StatusBanner compact tone="danger" title={t("mcp.readError")} description={mcpError}
            actionLabel={t("common.retry")} onAction={() => void refreshMcp()} />}
          {!mcpSnapshot && !mcpError && <p role="status" className="app-panel p-4 text-[13px] text-muted">{t("mcp.loading")}</p>}
          {mcpSnapshot && totalMcps === 0 && (
            <div className="app-panel flex flex-wrap items-center justify-between gap-3 p-4">
              <p className="text-[13px] text-muted">{t("dashboard.emptyMcps")}</p>
              <Link to="/install?view=mcp" className={cn("app-toolbar-button app-toolbar-button-secondary", focusRing)}>
                <Plug className="h-4 w-4" aria-hidden="true" />{t("mcp.install")}
              </Link>
            </div>
          )}
          {mcpOverview.length > 0 && (
            <ul className="app-panel divide-y divide-border-subtle overflow-hidden">
              {mcpOverview.map(({ entry, coverage }) => {
                const coverageLabel = t("mcp.agentCoverage", { present: coverage, total: autoMcpAgents.length });
                return (
                  <li key={entry.name}>
                    <Link to="/mcp" className={rowClass}>
                      <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-md", mcpTone)}>
                        <Plug className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span title={entry.name} className="min-w-0 truncate text-[13px] font-medium text-primary">{entry.name}</span>
                      <McpTransportBadge transport={entry.transport} />
                      <span role="img" title={coverageLabel} aria-label={coverageLabel} className={cn(countPill, mcpTone, "ml-auto")}>
                        {coverage}/{autoMcpAgents.length}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
