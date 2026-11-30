// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_CHANGED_EVENT } from "../hooks/useMcp";
import type { McpSnapshot } from "../lib/mcp";
import { MEMORY_ROOT, type MemorySnapshot } from "../lib/memory";
import { GlobalMemory } from "./GlobalMemory";

const { invoke, openUrl } = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("../i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const running: MemorySnapshot = {
  installed: true, running: true, healthy: true, version: "0.5.6",
  runtime_dir: "D:/software/openviking",
  config_path: "D:/software/openviking/ov.local.conf",
  studio_url: "http://127.0.0.1:1933/studio/",
  mcp_url: "http://127.0.0.1:1933/mcp",
  opencode_auth_ready: true,
  port: 1933,
  error: null,
  log_tail: "",
  config: {
    vlm_provider: "opencode-go", vlm_model: "deepseek-v4.1-flash", embedding_provider: "openai",
    embedding_api_base: "http://10.200.20.8:8001/v1", embedding_model: "youtu-embedding",
    embedding_dimension: 2048, workspace: "D:/software/openviking/data", host: "127.0.0.1", port: 1933,
  },
};
const clients: McpSnapshot = {
  entries: [], can_undo: false,
  agents: [
    { key: "codex", name: "Codex", path: "/codex", format: "codex", error: null, servers: [] },
    { key: "cursor", name: "Cursor", path: "/cursor", format: "standard", error: null, servers: [] },
    { key: "unavailable", name: "Unavailable", path: null, format: null, error: null, servers: [] },
  ],
};

let snapshot: MemorySnapshot;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  snapshot = running;
  openUrl.mockResolvedValue(undefined);
  invoke.mockImplementation(async (command, { request }) => {
    if (command === "mcp_request") {
      if (request.action === "snapshot") return clients;
      if (request.action === "deploy") return { operations: request.agents.map((agent: string) => ({ agent, outcome: "write" })) };
      return {};
    }
    if (request.action === "start") snapshot = running;
    if (request.action === "save_config") snapshot = { ...snapshot, config: request.config };
    if (request.action === "api") {
      if (request.path.startsWith("/api/v1/fs/ls")) return { result: [{ uri: `${MEMORY_ROOT}/profile.md`, name: "profile.md", isDir: false }] };
      if (request.path.startsWith("/api/v1/content/read")) return { result: "## Sample note" };
    }
    return snapshot;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<GlobalMemory />));
async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

describe("Global Memory", () => {
  it("embeds the running Studio, reloads it, and opens the browser fallback", async () => {
    await render();
    const iframe = host.querySelector("iframe");
    expect(iframe?.src).toBe(running.studio_url);
    await click("memory.reloadStudio");
    expect(host.querySelector("iframe")).not.toBe(iframe);
    await click("memory.openStudio");
    expect(openUrl).toHaveBeenCalledWith(running.studio_url);
  });

  it("shows a start prompt when stopped and opens Studio after starting", async () => {
    snapshot = { ...running, running: false, healthy: false };
    await render();
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.textContent).toContain("memory.stoppedTitle");
    await click("memory.startService");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: { action: "start" } });
    expect(host.querySelector("iframe")?.src).toBe(running.studio_url);
  });

  it("saves the HTTP MCP server and deploys to configurable Agents with a refresh event", async () => {
    const changed = vi.fn();
    window.addEventListener(MCP_CHANGED_EVENT, changed, { once: true });
    await render();
    await click("memory.syncAll");
    expect(invoke).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ request: expect.objectContaining({
      action: "save", update: false, name: "openviking", server: { transport: "http", url: running.mcp_url },
    }) }));
    expect(invoke).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ request: {
      action: "deploy", agents: ["codex", "cursor"], names: ["openviking"], enable: true, adopt: true,
    } }));
    expect(changed).toHaveBeenCalledOnce();
  });

  it("offers OpenCode Go presets and submits the selected model", async () => {
    await render();
    await click("memory.config");
    const input = host.querySelector<HTMLInputElement>("input[list]")!;
    expect(input.value).toBe("deepseek-v4.1-flash");
    expect(host.querySelector('datalist option[value="kimi-k3"]')).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "kimi-k3");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("memory.saveConfig");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: {
      action: "save_config", config: { ...running.config, vlm_model: "kimi-k3" },
    } });
  });

  it("browses memory and renders the selected markdown", async () => {
    await render();
    await click("memory.explorer");
    expect(invoke).toHaveBeenCalledWith("memory_request", { request: expect.objectContaining({
      action: "api", method: "GET", path: expect.stringContaining(`uri=${encodeURIComponent(MEMORY_ROOT)}`),
    }) });
    await click("profile.md");
    expect(Array.from(host.querySelectorAll("h2")).some((heading) => heading.textContent === "Sample note")).toBe(true);
  });
});
