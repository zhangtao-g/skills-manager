import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { mcpError, mcpRequest, type McpRequest, type McpSnapshot } from "../lib/mcp";

export const MCP_CHANGED_EVENT = "skills-manager:mcp-changed";

export function useMcpSnapshot(projectId?: string) {
  const [result, setResult] = useState<{ projectId?: string; data: McpSnapshot | null; error: string } | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const ticket = ++generation.current;
    try {
      const data = await mcpRequest<McpSnapshot>({ action: "snapshot" }, projectId);
      if (generation.current === ticket) setResult({ projectId, data, error: "" });
    } catch (error) {
      if (generation.current === ticket) setResult({ projectId, data: null, error: mcpError(error) });
    }
  }, [projectId]);
  useEffect(() => {
    let cancelled = false;
    const scheduleRefresh = () => {
      const ticket = generation.current;
      // The mutation caller also refreshes its own snapshot. Reuse that update if it has started.
      void Promise.resolve().then(() => {
        if (!cancelled && generation.current === ticket) return refresh();
      });
    };
    window.addEventListener(MCP_CHANGED_EVENT, scheduleRefresh);
    scheduleRefresh();
    return () => {
      cancelled = true;
      window.removeEventListener(MCP_CHANGED_EVENT, scheduleRefresh);
      generation.current += 1;
    };
  }, [refresh]);
  const scoped = result?.projectId === projectId ? result : null;
  return { data: scoped?.data ?? null, error: scoped?.error ?? "", refresh };
}

export function useMcpMutation(projectId: string | undefined, refresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const run = async <T,>(request: McpRequest): Promise<T> => {
    if (pending.current) throw new Error("An MCP operation is already running");
    pending.current = true;
    setBusy(true);
    try {
      const response = await mcpRequest<T>(request, projectId);
      window.dispatchEvent(new CustomEvent(MCP_CHANGED_EVENT));
      await refresh();
      return response;
    } catch (error) {
      toast.error(mcpError(error));
      throw error;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}
