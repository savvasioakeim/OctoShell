/** Asks what to do when a server you started finds its port taken. */
import { ConfirmRemove } from "../ui/ConfirmRemove";
import { serviceStore, useServices } from "./serviceStore";

export function PortBusyDialog() {
  const s = useServices().find((s) => s.asking && s.busy);
  if (!s?.busy) return null;
  const { port, by, pids, guessed } = s.busy;
  return (
    <ConfirmRemove
      title={`Port ${port} is in use`}
      message={
        `"${s.name}" did not start, because ${by} has port ${port}. ` +
        (pids.length ? "Stop that and start yours? Work it has not saved is lost." : "OctoShell can't stop it from here.")
      }
      confirmLabel="Stop it and start"
      disabled={!pids.length}
      onCancel={() => serviceStore.answer(s.id, null)}
      onConfirm={() => serviceStore.answer(s.id, { stop: pids })}
    >
      {guessed && (
        <p className="mt-2 text-xs leading-relaxed text-muted">
          The project names no port, so {port} is a guess. If its server uses another one,{" "}
          <button onClick={() => serviceStore.answer(s.id, { anyway: true })} className="text-accent underline">
            start it anyway
          </button>
          .
        </p>
      )}
    </ConfirmRemove>
  );
}
