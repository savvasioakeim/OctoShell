import logoUrl from "../assets/logo.png";

/** The way back to the main hub: a line over the middle column that dips to hold the logo. */
export function HubButton({ onClick }: { onClick: () => void }) {
  return (
    <div className="flex h-10 min-w-0">
      <div className="min-w-0 flex-1 border-t border-edge" />
      {/* A press leaves the keyboard where it is, for the way back. */}
      <button onClick={onClick} onMouseDown={(e) => e.preventDefault()} title="Main hub" className="group relative flex h-9 w-32 shrink-0 items-center justify-center">
        <svg aria-hidden viewBox="0 0 128 36" className="absolute inset-0 fill-panel stroke-edge transition-colors group-hover:stroke-accent group-focus-visible:stroke-accent">
          <path d="M0 .5H14L36 35.5H92L114 .5H128" />
        </svg>
        <img src={logoUrl} alt="" className="relative -mt-0.5 h-[26px] w-[26px]" />
      </button>
      <div className="min-w-0 flex-1 border-t border-edge" />
    </div>
  );
}
