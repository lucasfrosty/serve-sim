// Discovery and switching for React Native / Expo dev servers (Metro).
//
// A dev client build can be pointed at any Metro instance at runtime by
// opening `<scheme>://expo-development-client/?url=<metro url>` on the device
// — the same thing the dev menu's "Configure bundler" screen does. That makes
// switching bundlers a one-shot `simctl openurl`, so the preview UI can offer
// it as a list of running servers instead of a manual IP/port form.
//
// Everything runs through the host exec channel rather than browser fetches:
// Metro's dev server is a different origin than the preview page, and its
// CORS headers are not guaranteed across versions.

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFn = (cmd: string) => Promise<ExecResult>;

export interface DevServer {
  port: number;
  /** PID of the process listening on `port`. */
  pid: number;
  /** `expoClient.name` from the manifest, when the server serves one. */
  name: string | null;
  /** `expoClient.slug` from the manifest. */
  slug: string | null;
  /** URL schemes the project registers; first one is used for the deep link. */
  schemes: string[];
  /** Working directory of the Metro process — the worktree the server serves. */
  projectDir: string | null;
}

/** Loopback host used for the deep link. Simulators share the host's network. */
const DEV_SERVER_HOST = "127.0.0.1";

/** Metro answers `/status` with this marker; used to tell it from other ports. */
const PACKAGER_STATUS = "packager-status:running";

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;

// ─── Shell commands ────────────────────────────────────────────────────────
//
// `lsof -F` output is used everywhere instead of the column format: it emits
// one field per line prefixed by a field character (`p` pid, `n` name), which
// survives names containing spaces.

export const LISTENING_SOCKETS_CMD = "lsof -nP -iTCP -sTCP:LISTEN -F pn";

export function statusProbeCommand(ports: number[]): string {
  const list = ports.filter(isValidPort).join(" ");
  if (!list) return "true";
  // One shell loop rather than one exec per port: each probe is a sub-second
  // curl, and a round trip through the control socket costs more than the
  // probe does.
  return (
    `for p in ${list}; do printf '%s ' "$p"; ` +
    `curl -s -m 1 "http://${DEV_SERVER_HOST}:$p/status" || true; printf '\\n'; done`
  );
}

export function projectDirCommand(pids: number[]): string {
  const list = pids.filter((pid) => Number.isInteger(pid) && pid > 0).join(",");
  if (!list) return "true";
  return `lsof -nP -a -p ${list} -d cwd -F pn`;
}

export function manifestCommand(port: number): string {
  if (!isValidPort(port)) return "true";
  // The manifest endpoint needs the platform header; without it the dev server
  // serves the browser-facing dev page instead.
  return (
    `curl -s -m 2 -H 'expo-platform: ios' ` +
    `-H 'accept: application/expo+json,application/json' ` +
    `"http://${DEV_SERVER_HOST}:${port}/"`
  );
}

/** Sockets the app process has open — used to spot the server it is on now. */
export function establishedPortsCommand(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return "true";
  return `lsof -nP -a -p ${pid} -iTCP -sTCP:ESTABLISHED -F n`;
}

export function openUrlCommand(udid: string, url: string): string {
  return `xcrun simctl openurl ${shellQuote(udid)} ${shellQuote(url)}`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// ─── Parsers ───────────────────────────────────────────────────────────────

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port < 65536;
}

/** Trailing `:port` of an lsof name, e.g. `*:8081` or `[::1]:8081`. */
function portFromSocketName(name: string): number | null {
  const match = /:(\d+)$/.exec(name.trim());
  if (!match) return null;
  const port = Number(match[1]);
  return isValidPort(port) ? port : null;
}

export interface ListeningSocket {
  pid: number;
  port: number;
}

export function parseListeningSockets(stdout: string): ListeningSocket[] {
  const seen = new Set<string>();
  const sockets: ListeningSocket[] = [];
  let pid: number | null = null;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) ? parsed : null;
    } else if (line.startsWith("n") && pid !== null) {
      const port = portFromSocketName(line.slice(1));
      if (port === null) continue;
      const key = `${pid}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sockets.push({ pid, port });
    }
  }
  return sockets;
}

/** Ports whose `/status` answered like Metro. Input: `<port> <body>` lines. */
export function parsePackagerPorts(stdout: string): number[] {
  const ports: number[] = [];
  for (const line of stdout.split("\n")) {
    const [portText, ...rest] = line.trim().split(/\s+/);
    if (!portText) continue;
    if (!rest.join(" ").startsWith(PACKAGER_STATUS)) continue;
    const port = Number(portText);
    if (isValidPort(port)) ports.push(port);
  }
  return ports;
}

export function parseProjectDirs(stdout: string): Map<number, string> {
  const dirs = new Map<number, string>();
  let pid: number | null = null;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) ? parsed : null;
    } else if (line.startsWith("n") && pid !== null) {
      const dir = line.slice(1).trim();
      if (dir) dirs.set(pid, dir);
    }
  }
  return dirs;
}

/** Remote ports of a process's connections, from `lsof -F n` output. */
export function parseRemotePorts(stdout: string): number[] {
  const ports = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("n")) continue;
    const arrow = line.indexOf("->");
    if (arrow === -1) continue;
    const port = portFromSocketName(line.slice(arrow + 2));
    if (port !== null) ports.add(port);
  }
  return [...ports];
}

export interface ManifestInfo {
  name: string | null;
  slug: string | null;
  schemes: string[];
}

export function parseManifest(stdout: string): ManifestInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const extra = (parsed as { extra?: { expoClient?: Record<string, unknown> } }).extra;
  const client = extra?.expoClient;
  if (!client) return null;

  const rawScheme = client.scheme;
  const schemes = (Array.isArray(rawScheme) ? rawScheme : [rawScheme])
    .filter((s): s is string => typeof s === "string" && SCHEME_RE.test(s));

  return {
    name: typeof client.name === "string" ? client.name : null,
    slug: typeof client.slug === "string" ? client.slug : null,
    schemes,
  };
}

// ─── Labels and links ──────────────────────────────────────────────────────

/**
 * What to show as the server's name. Every worktree of one repo reports the
 * same `expoClient.name`, so the checkout directory is the only label that
 * tells them apart — fall back to the manifest only when it is unknown.
 */
export function devServerLabel(server: DevServer): string {
  const dirName = server.projectDir?.split("/").filter(Boolean).pop();
  return dirName ?? server.name ?? server.slug ?? `Port ${server.port}`;
}

export function devClientUrl(scheme: string, port: number): string | null {
  if (!SCHEME_RE.test(scheme) || !isValidPort(port)) return null;
  const target = encodeURIComponent(`http://${DEV_SERVER_HOST}:${port}`);
  return `${scheme}://expo-development-client/?url=${target}`;
}

/** Deep link that moves the running dev client onto `server`. */
export function switchUrlFor(server: DevServer): string | null {
  for (const scheme of server.schemes) {
    const url = devClientUrl(scheme, server.port);
    if (url) return url;
  }
  return null;
}

// ─── Orchestration ─────────────────────────────────────────────────────────

async function run(exec: ExecFn, cmd: string): Promise<string> {
  const res = await exec(cmd);
  return res.exitCode === 0 ? res.stdout : "";
}

/** Every Metro instance listening on this host, newest port order preserved. */
export async function discoverDevServers(exec: ExecFn): Promise<DevServer[]> {
  const sockets = parseListeningSockets(await run(exec, LISTENING_SOCKETS_CMD));
  if (!sockets.length) return [];

  const uniquePorts = [...new Set(sockets.map((s) => s.port))].sort((a, b) => a - b);
  const packagerPorts = parsePackagerPorts(
    await run(exec, statusProbeCommand(uniquePorts)),
  );
  if (!packagerPorts.length) return [];

  const pidByPort = new Map(sockets.map((s) => [s.port, s.pid]));
  const pids = [...new Set(packagerPorts.map((p) => pidByPort.get(p) ?? 0))].filter(Boolean);

  const [dirs, manifests] = await Promise.all([
    run(exec, projectDirCommand(pids)).then(parseProjectDirs),
    Promise.all(
      packagerPorts.map(async (port) => [
        port,
        parseManifest(await run(exec, manifestCommand(port))),
      ] as const),
    ).then((entries) => new Map(entries)),
  ]);

  return packagerPorts.map((port) => {
    const pid = pidByPort.get(port) ?? 0;
    const manifest = manifests.get(port) ?? null;
    return {
      port,
      pid,
      name: manifest?.name ?? null,
      slug: manifest?.slug ?? null,
      schemes: manifest?.schemes ?? [],
      projectDir: dirs.get(pid) ?? null,
    };
  });
}

/** Which of `servers` the app process is talking to, if any. */
export async function detectCurrentPort(
  exec: ExecFn,
  pid: number | undefined,
  servers: DevServer[],
): Promise<number | null> {
  if (!pid) return null;
  const remote = new Set(parseRemotePorts(await run(exec, establishedPortsCommand(pid))));
  return servers.find((s) => remote.has(s.port))?.port ?? null;
}

/** Point the dev client at `server`. Resolves to an error string, or null. */
export async function switchToDevServer(
  exec: ExecFn,
  udid: string,
  server: DevServer,
): Promise<string | null> {
  const url = switchUrlFor(server);
  if (!url) return "This project registers no URL scheme to open.";
  const res = await exec(openUrlCommand(udid, url));
  if (res.exitCode !== 0) {
    return res.stderr.trim() || `simctl openurl failed (exit ${res.exitCode})`;
  }
  return null;
}
