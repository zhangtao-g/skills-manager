// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_CHANGED_EVENT, useMcpMutation, useMcpSnapshot } from "../hooks/useMcp";
import type { McpAgent, McpSnapshot, McpStatus } from "../lib/mcp";
import { McpManager } from "./McpManager";
import {
  copyMcpJson, countActiveAgentMcps, countAgentMcpIssues, countMcpEntryCoverage,
  countSyncedMcpEntries, getMcpAgentAction, isVisibleMcpAgent, McpAgentDots,
} from "./mcpShared";

const { request, clipboard, messages } = vi.hoisted(() => ({
  request: vi.fn(),
  clipboard: vi.fn(),
  messages: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("../lib/mcp", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/mcp")>(),
  mcpRequest: request,
}));
vi.mock("../context/AppContext", () => ({ useApp: () => ({ presets: [], viewedPreset: null }) }));
vi.mock("../i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("sonner", () => ({ toast: messages }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: clipboard }));

const agent = (key: string, overrides: Partial<McpAgent> = {}): McpAgent => ({
  key, name: key, path: null, format: null, error: null, servers: [], ...overrides,
});
const server = (status: McpStatus, owners: string[] | null = null) => ({
  name: "alpha", status, importable: true, owners,
});
const snapshot: McpSnapshot = {
  entries: [
    { name: "alpha", description: "Search service", transport: "stdio", tags: ["search"], presets: [] },
    { name: "beta", description: "", transport: "sse", tags: [], presets: [] },
  ],
  agents: [
    agent("local_shared_skills", { servers: [server("absent")] }),
    agent("codex", { path: "/config/codex", servers: [server("changed", ["direct"])] }),
    agent("claude", { path: "/config/claude", servers: [server("external")] }),
    agent("other", { path: "/config/other", servers: [server("conflict")] }),
  ],
  can_undo: false,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  clipboard.mockResolvedValue(undefined);
  request.mockImplementation(async ({ action }) => {
    if (action === "snapshot") return snapshot;
    if (action === "render") return { text: '{"mcpServers":{}}' };
    if (action === "deploy") return { operations: [] };
    if (action === "detail") return { description: "", tags: [], server: { transport: "stdio", command: "example" } };
    return {};
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderManager() {
  await act(async () => root.render(<MemoryRouter><McpManager projectId="project" /></MemoryRouter>));
}

async function click(selector: string, from: ParentNode = host) {
  const element = from.querySelector<HTMLElement>(selector);
  expect(element).not.toBeNull();
  await act(async () => element!.click());
}

describe("MCP dashboard counts", () => {
  it.each([
    ["managed", 1, 0],
    ["external", 1, 0],
    ["outdated", 1, 1],
    ["conflict", 1, 1],
    ["changed", 1, 1],
    ["disabled", 0, 0],
    ["missing", 0, 0],
    ["absent", 0, 0],
  ] as const)("counts %s as %i active and %i issues", (status, active, issues) => {
    const client = agent("codex", { path: "/codex", servers: [server(status)] });
    expect(countActiveAgentMcps(client)).toBe(active);
    expect(countAgentMcpIssues(client)).toBe(issues);
    expect(countMcpEntryCoverage("alpha", [client])).toBe(active);
  });

  it("counts each active library entry once, including on visible agents without a writable config", () => {
    expect(countSyncedMcpEntries(snapshot)).toBe(1);
    expect(countSyncedMcpEntries({
      ...snapshot,
      agents: [...snapshot.agents, agent("external", { servers: [
        { ...server("external"), name: "beta" },
        { ...server("managed"), name: "outside-library" },
      ] })],
    })).toBe(2);
    expect(countSyncedMcpEntries({ ...snapshot, agents: [agent("codex", { servers: [server("disabled")] })] })).toBe(0);
  });

  it("counts matching active entries only on visible, configurable agents", () => {
    const clients = [
      ...snapshot.agents,
      agent("read-only", { servers: [server("external")] }),
      agent("invalid", { path: "/invalid", error: "Invalid config", servers: [server("changed")] }),
      agent("unrelated", { path: "/unrelated", servers: [{ ...server("managed"), name: "beta" }] }),
    ];
    expect(countMcpEntryCoverage("alpha", clients)).toBe(3);
    expect(countMcpEntryCoverage("beta", clients)).toBe(1);
    expect(countMcpEntryCoverage("absent", clients)).toBe(0);
  });
});

function SnapshotProbe({ projectId }: { projectId?: string }) {
  const { data, refresh } = useMcpSnapshot(projectId);
  const { run } = useMcpMutation(projectId, refresh);
  return <>
    <output data-scope={projectId ?? "global"}>{data?.entries.length}</output>
    {projectId && <button type="button" onClick={() => void run({ action: "undo" }).catch(() => undefined)}>Undo</button>}
  </>;
}

it("refreshes subscribed snapshots once after a successful mutation and leaves them alone after a failure", async () => {
  let current = snapshot;
  const changes = vi.fn();
  request.mockImplementation(async ({ action }) => {
    if (action === "snapshot") return current;
    current = { ...snapshot, entries: snapshot.entries.slice(1) };
    return {};
  });
  window.addEventListener(MCP_CHANGED_EVENT, changes);
  try {
    await act(async () => root.render(<><SnapshotProbe /><SnapshotProbe projectId="project" /></>));
    expect([...host.querySelectorAll("output")].map((output) => output.value)).toEqual(["2", "2"]);
    request.mockClear();
    await click("button");
    expect(changes).toHaveBeenCalledTimes(1);
    expect(request.mock.calls).toHaveLength(3);
    expect(request).toHaveBeenCalledWith({ action: "snapshot" }, undefined);
    expect(request).toHaveBeenCalledWith({ action: "snapshot" }, "project");
    expect([...host.querySelectorAll("output")].map((output) => output.value)).toEqual(["1", "1"]);

    request.mockClear();
    request.mockRejectedValueOnce(new Error("Undo failed"));
    await click("button");
    expect(changes).toHaveBeenCalledTimes(1);
    expect(request.mock.calls).toEqual([[{ action: "undo" }, "project"]]);

    await act(async () => root.render(null));
    request.mockClear();
    await act(async () => { window.dispatchEvent(new CustomEvent(MCP_CHANGED_EVENT)); });
    expect(request).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener(MCP_CHANGED_EVENT, changes);
  }
});

describe("MCP client status", () => {
  it("hides skill-only directories unless they already have MCP configuration", () => {
    expect(isVisibleMcpAgent(agent("codex"))).toBe(true);
    expect(isVisibleMcpAgent(agent("local_shared_skills", { path: " ", servers: [server("absent")] }))).toBe(false);
    expect(isVisibleMcpAgent(agent("local_lingma_skills", { path: "/custom/mcp.json" }))).toBe(true);
    expect(isVisibleMcpAgent(agent("local_shared_skills", { servers: [server("external")] }))).toBe(true);
  });

  it.each([
    ["managed", true, true, "disable"],
    ["managed", true, false, "inspect"],
    ["external", true, false, "adopt"],
    ["disabled", true, false, "adopt"],
    ["disabled", false, false, "inspect"],
    ["outdated", true, true, "sync"],
    ["absent", false, false, "enable"],
    ["missing", false, true, "enable"],
    ["changed", true, true, "release"],
    ["conflict", true, false, "inspect"],
  ] as const)("maps %s (importable=%s, direct=%s) to %s", (status, importable, direct, action) => {
    expect(getMcpAgentAction(status, importable, direct)).toBe(action);
  });

  it("shows present clients first and expands without triggering the card", async () => {
    const onClick = vi.fn();
    const onAgentClick = vi.fn();
    const configured = agent("configured", { path: "/configured", servers: [server("managed", ["direct"])] });
    await act(async () => root.render(<div onClick={onClick}>
      <McpAgentDots entryName="alpha" limit={1} agents={[
        agent("available", { path: "/available" }),
        configured,
        agent("invalid", { path: "/invalid", error: "Invalid JSON" }),
      ]} onAgentClick={onAgentClick} />
    </div>));
    expect(host.textContent).toContain("1/2");
    expect(host.querySelector("button")?.title).toBe("configured · mcp.status.managed · mcp.clickToDisable");
    await click('button[title^="configured"]');
    expect(onAgentClick).toHaveBeenCalledWith(configured, "managed", true, true);
    await click('button[aria-label="common.expandAll"]');
    expect(host.querySelector('button[title^="available"]')).not.toBeNull();
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("MCP library workflows", () => {
  it("copies visible or selected entries as standard JSON and preserves the list mode", async () => {
    await renderManager();
    expect(host.querySelector('option[value="local_shared_skills"]')).toBeNull();
    const copyToolbar = "header button";
    await click(copyToolbar);
    expect(request).toHaveBeenLastCalledWith({ action: "render", names: ["alpha", "beta"], format: "standard" }, "project");
    expect(clipboard).toHaveBeenCalledWith('{"mcpServers":{}}');

    await click('input[aria-label="mcp.selectEntry"]');
    await click('button[aria-label="mcp.viewList"]');
    expect(localStorage.getItem("skills-manager:mcp-view-mode")).toBe("list");
    expect(host.querySelector('button[aria-label="mcp.viewList"]')?.getAttribute("aria-pressed")).toBe("true");
    await click(copyToolbar);
    expect(request).toHaveBeenLastCalledWith({ action: "render", names: ["alpha"], format: "standard" }, "project");

    await act(async () => {
      const tags = host.querySelector<HTMLSelectElement>('select[aria-label="mcp.tags"]')!;
      tags.value = "search";
      tags.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("input[aria-label='mcp.selectEntry']");
    await click(copyToolbar);
    expect(request).toHaveBeenLastCalledWith({ action: "render", names: ["alpha"], format: "standard" }, "project");
  });

  it("previews adoption and confirms release for the exact clicked agent", async () => {
    await renderManager();
    await click('button[title^="claude · mcp.status.external"]');
    expect(request).toHaveBeenLastCalledWith({
      action: "deploy", names: ["alpha"], agents: ["claude"], preview: true, enable: true, adopt: true,
    }, "project");
    expect(document.querySelector(".mcp-detail-content")).toBeNull();
    const buttons = () => [...host.querySelectorAll("button")];
    await act(async () => buttons().find((button) => button.textContent === "common.cancel")!.click());
    await click('button[title^="codex · mcp.status.changed"]');
    await act(async () => buttons().find((button) => button.textContent === "mcp.release")!.click());
    expect(request).toHaveBeenCalledWith({ action: "release", agent: "codex", name: "alpha" }, "project");
  });

  it("opens the detail drawer for a conflict and copies a single entry from it", async () => {
    await renderManager();
    await click('button[title^="other · mcp.status.conflict"]');
    const drawer = document.querySelector(".mcp-detail-content")!;
    expect(drawer.textContent).toContain("mcp.conflictHint");
    expect(drawer.querySelector(".bg-accent-bg")?.textContent).toContain("other");
    expect(drawer.textContent).toContain("mcp.configurationEditor");
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ action: "deploy" }), expect.anything());
    await act(async () => {
      const preview = drawer.querySelector("details")!;
      preview.open = true;
      preview.dispatchEvent(new Event("toggle"));
    });
    expect(drawer.querySelector<HTMLTextAreaElement>('textarea[aria-label="mcp.jsonPreview"]')?.value).toBe('{"mcpServers":{}}');
    const copyButton = [...drawer.querySelectorAll("button")].find((button) => button.textContent === "mcp.copyJson");
    await act(async () => copyButton!.click());
    expect(request).toHaveBeenLastCalledWith({ action: "render", names: ["alpha"], format: "standard" }, "project");
  });

  it("uses the browser clipboard when the Tauri clipboard is unavailable", async () => {
    const browserClipboard = vi.fn().mockResolvedValue(undefined);
    clipboard.mockRejectedValue(new Error("No Tauri clipboard"));
    vi.spyOn(window, "navigator", "get").mockReturnValue({ clipboard: { writeText: browserClipboard } } as unknown as Navigator);
    try {
      await copyMcpJson(["alpha"], "project");
      expect(browserClipboard).toHaveBeenCalledWith('{"mcpServers":{}}');
      expect(messages.success).toHaveBeenCalledWith("mcp.copiedJson");
    } finally {
      vi.restoreAllMocks();
    }
  });
});
