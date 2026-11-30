import { BrowserRouter, Routes, Route, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Toaster } from "sonner";
import { AppProvider, useApp } from "./context/AppContext";
import { ThemeProvider, useThemeContext } from "./context/ThemeContext";
import { HelpDialog } from "./components/HelpDialog";
import { CloseActionGuard } from "./components/CloseActionGuard";
import { FirstRunRestoreDialog } from "./components/FirstRunRestoreDialog";
import { Layout } from "./components/Layout";
import { Dashboard } from "./views/Dashboard";
import { MySkills } from "./views/MySkills";
import { WorkspaceView } from "./views/WorkspaceView";
import { CODING_WORKSPACE_CONFIG, LOBSTER_WORKSPACE_CONFIG, type WorkspaceConfig } from "./views/workspaceConfigs";
import { InstallSkills } from "./views/InstallSkills";
import { Settings } from "./views/Settings";
import { ProjectDetail } from "./views/ProjectDetail";
import { Backup } from "./views/Backup";
import { McpManager } from "./views/McpManager";
import { McpInstall } from "./views/McpInstall";
import { McpBackup } from "./views/McpBackup";
import { GlobalMemory } from "./views/GlobalMemory";
import { McpTabs } from "./views/mcpShared";

function LibraryPage() {
  const { t } = useTranslation();
  return <McpTabs skills={<MySkills />} mcp={<McpManager />} skillLabel={t("sidebar.mySkills")} mcpLabel={t("mcp.library")} />;
}

function InstallPage() {
  const { t } = useTranslation();
  return <McpTabs skills={<InstallSkills />} mcp={<McpInstall />} skillLabel={t("sidebar.installSkills")} mcpLabel={t("mcp.install")} />;
}

function BackupPage() {
  const { t } = useTranslation();
  return <McpTabs skills={<Backup />} mcp={<McpBackup />} skillLabel={t("sidebar.backup")} mcpLabel={t("mcp.backup")} />;
}

function WorkspacePage({ config }: { config: WorkspaceConfig }) {
  const { t } = useTranslation();
  const { agentKey } = useParams();
  const { tools } = useApp();
  const title = tools.find((tool) => tool.key === agentKey)?.display_name;
  return <McpTabs skills={<WorkspaceView config={config} />}
    mcp={<McpManager agentKey={agentKey} workspaceTitle={title || t("mcp.workspace")} />}
    skillLabel="Skills" mcpLabel="MCP" />;
}

function ProjectPage() {
  const { id } = useParams();
  const { projects } = useApp();
  const project = projects.find((item) => item.id === id);
  return <McpTabs skills={<ProjectDetail />}
    mcp={project && <McpManager key={project.id} projectId={project.id} workspaceTitle={project.name} />}
    skillLabel="Skills" mcpLabel="MCP" />;
}

function ThemedToaster() {
  const { resolvedTheme } = useThemeContext();
  return (
    <Toaster
      theme={resolvedTheme}
      position="bottom-right"
      toastOptions={{
        style: {
          background: "var(--color-surface)",
          border: "1px solid var(--color-border)",
          color: "var(--color-text-primary)",
        },
      }}
    />
  );
}

function App() {
  return (
    <ThemeProvider>
      <AppProvider>
        <BrowserRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<Dashboard />} />
              <Route path="/my-skills" element={<LibraryPage />} />
              <Route path="/mcp" element={<McpManager />} />
              <Route path="/global-workspace/:agentKey?" element={<WorkspacePage config={CODING_WORKSPACE_CONFIG} />} />
              <Route path="/lobster-workspace/:agentKey?" element={<WorkspacePage config={LOBSTER_WORKSPACE_CONFIG} />} />
              <Route path="/install" element={<InstallPage />} />
              <Route path="/memory" element={<GlobalMemory />} />
              <Route path="/backup" element={<BackupPage />} />
              <Route path="/project/:id" element={<ProjectPage />} />
              <Route path="/settings" element={<Settings />} />
            </Route>
          </Routes>
          <HelpDialog />
          <CloseActionGuard />
          <FirstRunRestoreDialog />
        </BrowserRouter>
        <ThemedToaster />
      </AppProvider>
    </ThemeProvider>
  );
}

export default App;
