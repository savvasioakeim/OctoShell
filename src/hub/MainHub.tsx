import type { ReactNode } from "react";
import hubUrl from "../assets/hub.webp";
import { WORKSPACES, type WorkspaceId } from "./workspaces";

/** The first page: a card for each workspace. */
export function MainHub({ status, onOpen }: { status: Record<WorkspaceId, ReactNode>; onOpen: (id: WorkspaceId) => void }) {
  return (
    <main
      aria-label="Main hub"
      style={{ backgroundImage: `url(${hubUrl})` }}
      className="absolute inset-0 flex flex-col items-center justify-center gap-8 overflow-y-auto bg-black bg-cover bg-center p-8"
    >
      <h1 className="text-2xl font-semibold text-white">Choose a workspace</h1>
      <div className="flex flex-wrap justify-center gap-4">
        {WORKSPACES.map(({ id, name, about, Icon }, i) => (
          <button
            key={id}
            autoFocus={i === 0}
            aria-label={`Open ${name}`}
            aria-describedby={`workspace-${id}`}
            onClick={() => onOpen(id)}
            className="flex w-72 flex-col items-start gap-2 rounded-xl border border-edge bg-card p-5 text-left transition-colors hover:border-accent focus-visible:border-accent"
          >
            <span className="text-2xl text-accent"><Icon /></span>
            <span className="text-base font-semibold text-gray-100">{name}</span>
            <span id={`workspace-${id}`} className="text-sm leading-relaxed text-muted">
              {about}
              <span className="mt-2 block text-xs text-gray-300">{status[id]}</span>
            </span>
          </button>
        ))}
      </div>
    </main>
  );
}
