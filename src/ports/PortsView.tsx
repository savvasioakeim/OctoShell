// The Ports panel (sidebar tab). Shows the machine's LISTENING TCP ports plus any
// tracked ports the user pinned in Settings (even when free), each with the owning
// process and a kill button. This is the "see & manage open ports" surface — e.g.
// close a stale dev server squatting on 3000.

import { useState } from "react";
import { usePorts, portsStore, type PortInfo } from "./portsStore";
import { useSettings } from "../settings/settingsStore";
import { useServices } from "../services/serviceStore";
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { PlusIcon } from "../ui/icons";

interface Row {
  port: number;
  /** Processes listening on this port (empty = free / not in use). */
  procs: PortInfo[];
  tracked: boolean;
}

export function PortsView({ onOpenSettings }: { onOpenSettings: () => void }) {
  const ports = usePorts();
  const { trackedPorts } = useSettings().workspace;
  const [killing, setKilling] = useState<number | null>(null);
  const [asking, setAsking] = useState<Row | null>(null);
  const services = useServices();

  // Merge live listeners with tracked ports: group listeners by port, then union
  // with the tracked set so pinned-but-free ports still show. Tracked ports first
  // (in the user's order), then the rest ascending.
  const byPort = new Map<number, PortInfo[]>();
  for (const p of ports) {
    const arr = byPort.get(p.port) ?? [];
    arr.push(p);
    byPort.set(p.port, arr);
  }
  const trackedSet = new Set(trackedPorts);
  const trackedRows: Row[] = trackedPorts.map((port) => ({
    port,
    procs: byPort.get(port) ?? [],
    tracked: true,
  }));
  const otherRows: Row[] = [...byPort.keys()]
    .filter((port) => !trackedSet.has(port))
    .sort((a, b) => a - b)
    .map((port) => ({ port, procs: byPort.get(port) ?? [], tracked: false }));

  const kill = async ({ port, procs }: Row) => {
    setAsking(null);
    setKilling(port);
    try {
      await portsStore.kill(port, procs.map((p) => p.pid));
    } finally {
      setKilling(null);
    }
  };

  /** A server from the Services panel goes with one click. The rest can be anything,
   *  Docker or a system service too. */
  const askKill = (r: Row) =>
    services.some((s) => s.status === "running" && s.port === r.port) ? void kill(r) : setAsking(r);

  return (
    <div className="flex-1 overflow-y-auto p-2">
      {asking && (
        <ConfirmRemove
          title={`Stop what is using port ${asking.port}?`}
          message={`OctoShell did not start ${namesOf(asking)}. Work it has not saved is lost.`}
          confirmLabel="Stop it"
          onCancel={() => setAsking(null)}
          onConfirm={() => void kill(asking)}
        />
      )}
      <Group label="Tracked">
        {trackedRows.map((r) => (
          <PortRow key={`t-${r.port}`} row={r} killing={killing === r.port} onKill={() => askKill(r)} />
        ))}
        <button
          onClick={onOpenSettings}
          className="mt-1 w-full rounded-md border border-dashed border-edge px-2 py-1.5 text-[11px] text-muted transition-colors hover:border-accent/50 hover:text-gray-200"
        >
          <PlusIcon /> Edit tracked ports in Settings
        </button>
      </Group>

      {otherRows.length > 0 && (
        <Group label={`Other listening (${otherRows.length})`}>
          {otherRows.map((r) => (
            <PortRow key={`o-${r.port}`} row={r} killing={killing === r.port} onKill={() => askKill(r)} />
          ))}
        </Group>
      )}
    </div>
  );
}

/** Labelled explicitly: a bare number next to a process name reads as a version
 *  or a count as easily as a process id. */
const namesOf = (row: Row) => row.procs.map((p) => `${p.process} (PID: ${p.pid})`).join(", ");

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="px-1 pb-1 text-[10px] uppercase tracking-wider text-muted">{label}</div>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

function PortRow({ row, killing, onKill }: { row: Row; killing: boolean; onKill: () => void }) {
  const inUse = row.procs.length > 0;
  const proc = namesOf(row);
  return (
    <div
      className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs ${
        inUse ? "border-edge bg-card" : "border-edge/50 bg-well/30"
      }`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${inUse ? "bg-emerald-400" : "bg-edge"}`} />
      <span className="font-mono font-semibold text-gray-100">:{row.port}</span>
      <span className="min-w-0 flex-1 truncate text-muted" title={proc}>
        {inUse ? proc : "free"}
      </span>
      {inUse && (
        <button
          onClick={onKill}
          disabled={killing}
          title={`Kill the process on :${row.port}`}
          aria-label={`Kill the process on :${row.port}`}
          className="shrink-0 rounded-sm border border-red-400/40 bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-50"
        >
          {killing ? "…" : "Kill"}
        </button>
      )}
    </div>
  );
}
