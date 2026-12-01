import { useTranslation } from "react-i18next";
import { agentLabel } from "../lib/agentSources";

export function SourceAgentFilter({ options, value, onChange }: {
  options: ReadonlyMap<string, string>;
  value: string;
  onChange: (agent: string) => void;
}) {
  const { t } = useTranslation();
  if (!options.size) return null;
  return <label className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
    <span>{t("memory.sourceAgentFilter")}</span>
    <select className="app-input h-8 max-w-40 px-2 text-[12px]" value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">{t("memory.allAgentSources")}</option>
      {[...options].sort((a, b) => a[1].localeCompare(b[1])).map(([slug, label]) => <option key={slug} value={slug}>{label}</option>)}
    </select>
  </label>;
}

export function SourceAgentBadges({ agents, labels, showLabel = false, showUnknown = false }: {
  agents?: readonly string[];
  labels: ReadonlyMap<string, string>;
  showLabel?: boolean;
  showUnknown?: boolean;
}) {
  const { t } = useTranslation();
  const badge = "max-w-full break-words rounded-full border border-border-subtle bg-surface-hover px-2 py-0.5 text-[11px] text-muted";
  if (!agents?.length) return showUnknown ? <span className={badge}>{t("memory.sourceUnknown")}</span> : null;
  return <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1">
    {showLabel && <span className="text-[11px] text-muted">{t("memory.sourceAgent")}:</span>}
    {agents.map((slug) => <span key={slug} className={badge}>{agentLabel(slug, labels)}</span>)}
  </span>;
}
