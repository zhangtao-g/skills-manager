import { useState } from "react";
import { Download, FileUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { mcpError, mcpRequest, type McpImport } from "../lib/mcp";
import { McpFilePicker } from "./mcpShared";

export function McpBackup() {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  async function exportBackup() {
    setBusy(true);
    try {
      const { text } = await mcpRequest<{ text: string }>({ action: "export_backup", password });
      const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `skills-manager-mcp-${new Date().toISOString().slice(0, 10)}.mcpbackup`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPassword("");
      toast.success(t("mcp.backupDone"));
    } catch (error) {
      toast.error(mcpError(error));
    } finally {
      setBusy(false);
    }
  }

  async function restoreBackup() {
    if (!file) return;
    setBusy(true);
    try {
      const result = await mcpRequest<McpImport>({ action: "restore_backup", text: await file.text(), password });
      setPassword("");
      toast.success(t("mcp.backupRestored", { added: result.added.length, skipped: result.skipped.length }));
    } catch (error) {
      toast.error(mcpError(error));
    } finally {
      setBusy(false);
    }
  }

  return <div className="app-page gap-4">
    <header className="app-page-header">
      <h1 className="app-page-title">{t("mcp.backup")}</h1>
      <p className="app-page-subtitle">{t("mcp.backupSubtitle")}</p>
    </header>
    <section className="app-panel grid max-w-xl gap-4 p-4">
      <label className="grid gap-1 text-[13px]">{t("mcp.backupPassword")}
        <input className="app-input w-full" type="password" autoComplete="off" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <div>
        <button className="app-button-primary-sm" disabled={busy || Array.from(password).length < 10} onClick={() => void exportBackup()}><Download className="h-4 w-4" />{t("mcp.exportBackup")}</button>
      </div>
      <div className="border-t border-border-subtle pt-4">
        <McpFilePicker filename={file?.name} accept=".mcpbackup" disabled={busy} onPick={setFile} />
      </div>
      <div>
        <button className="app-button-sm" disabled={busy || !file || !password} onClick={() => void restoreBackup()}><FileUp className="h-4 w-4" />{t("mcp.importBackup")}</button>
      </div>
    </section>
  </div>;
}
