import { useCallback, useEffect, useState } from "react";
import { ReloadIcon } from "../icons";
import {
  detectCurrentPort,
  devServerLabel,
  discoverDevServers,
  switchToDevServer,
  switchUrlFor,
  type DevServer,
  type ExecFn,
} from "../utils/dev-servers";
import { CollapsibleSection } from "./collapsible-section";

/**
 * Lists the Metro dev servers running on the host and moves the dev client
 * between them, so switching bundlers does not need the in-app dev menu
 * (shake / ⌘D → Configure bundler). Only shown for React Native apps.
 */
export function DevServerTool({
  udid,
  currentApp,
  exec,
}: {
  udid: string;
  currentApp: { bundleId: string; isReactNative: boolean; pid?: number } | null;
  exec: ExecFn;
}) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<DevServer[] | null>(null);
  const [currentPort, setCurrentPort] = useState<number | null>(null);
  const [pendingPort, setPendingPort] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const appPid = currentApp?.pid;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const found = await discoverDevServers(exec);
      setServers(found);
      setCurrentPort(await detectCurrentPort(exec, appPid, found));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [exec, appPid]);

  // Probing costs a handful of execs, so only scan while the section is open.
  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  const switchTo = useCallback(
    async (server: DevServer) => {
      setPendingPort(server.port);
      setError(null);
      try {
        const failure = await switchToDevServer(exec, udid, server);
        if (failure) {
          setError(failure);
          return;
        }
        // The dev client reconnects a moment after the deep link opens; show
        // the target as current straight away and confirm on the next scan.
        setCurrentPort(server.port);
      } finally {
        setPendingPort(null);
      }
    },
    [exec, udid],
  );

  if (!currentApp?.isReactNative) return null;

  return (
    <CollapsibleSection
      open={open}
      onOpenChange={setOpen}
      data-testid="dev-server-tool"
      summaryClassName="grid [grid-template-columns:1fr_auto] items-center gap-2 text-left"
      summary={
        <span className="text-[11px] font-semibold text-white/50 uppercase tracking-[0.08em] leading-none inline-flex items-center">
          Dev Server
        </span>
      }
    >
      {error && (
        <div className="bg-danger/10 border border-danger/20 text-danger-soft text-[11px] px-2 py-1.5 rounded-md">
          {error}
        </div>
      )}

      <div className="flex flex-col gap-1">
        {servers?.map((server) => (
          <DevServerRow
            key={server.port}
            server={server}
            current={server.port === currentPort}
            pending={server.port === pendingPort}
            onSelect={() => switchTo(server)}
          />
        ))}
      </div>

      {servers && servers.length === 0 && !loading && (
        <p className="text-[11px] text-white/50">
          No Metro dev server is running on this host.
        </p>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-white/40">
          {loading ? "Scanning…" : `${servers?.length ?? 0} running`}
        </span>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          title="Rescan"
          aria-label="Rescan dev servers"
          className="inline-flex items-center gap-1 text-[11px] text-white/70 border border-white/8 bg-white/[0.04] rounded-md px-2 py-1 disabled:opacity-50"
        >
          <ReloadIcon size={11} strokeWidth={2.4} />
          Rescan
        </button>
      </div>
    </CollapsibleSection>
  );
}

function DevServerRow({
  server,
  current,
  pending,
  onSelect,
}: {
  server: DevServer;
  current: boolean;
  pending: boolean;
  onSelect: () => void;
}) {
  const switchable = switchUrlFor(server) !== null;
  const title = switchable
    ? `Point the dev client at port ${server.port}`
    : "This project registers no URL scheme to open";

  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!switchable || pending || current}
      title={title}
      aria-current={current}
      className={`flex items-center justify-between gap-2 text-left rounded-md px-2 py-1.5 border ${
        current
          ? "border-white/20 bg-white/[0.08]"
          : "border-white/8 bg-white/[0.04] hover:bg-white/[0.07]"
      } disabled:cursor-default ${switchable ? "" : "opacity-50"}`}
    >
      <span className="flex flex-col min-w-0">
        <span className="text-[12px] text-white/90 overflow-hidden text-ellipsis whitespace-nowrap">
          {devServerLabel(server)}
        </span>
        <span className="text-[10px] text-white/45 tabular-nums">
          :{server.port}
          {server.name ? ` · ${server.name}` : ""}
        </span>
      </span>
      <span className="text-[10px] uppercase tracking-[0.08em] text-white/60 shrink-0">
        {pending ? "Switching…" : current ? "Current" : "Switch"}
      </span>
    </button>
  );
}
