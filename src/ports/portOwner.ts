// Who holds a port, as far as the Ports panel needs to know: one of the servers
// OctoShell started (Services), or anything else on the machine. Kill asks first
// for anything else, since it may be another app, another session's server or a
// system process (macOS Control Center listens on :5000).

/** Whether a server OctoShell started and still runs is on `port`. Matches by
 *  port, not pid: the pid OctoShell spawned is often the parent of the process
 *  that holds the socket. */
export function startedByOctoShell(port: number, services: { status: string; port?: number }[]): boolean {
  return services.some((s) => s.status !== "exited" && s.port === port);
}
