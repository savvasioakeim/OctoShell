import logoUrl from "../assets/logo.png";

/** The way back to the main hub: a line over the middle column that dips to hold the logo. */
export function HubButton({ onClick }: { onClick: () => void }) {
  return (
    <div className="flex h-[34px] min-w-0">
      <div className="min-w-0 flex-1 border-t border-edge" />
      {/* A press leaves the keyboard where it is, for the way back. */}
      <button onClick={onClick} onMouseDown={(e) => e.preventDefault()} title="Main hub" className="group relative flex h-[30px] w-[116px] shrink-0 items-center justify-center">
        <svg aria-hidden viewBox="0 0 116 30" className="absolute inset-0 fill-panel stroke-edge transition-colors group-hover:stroke-accent group-focus-visible:stroke-accent">
          <path d="M0 .5H14L32 29.5H84L102 .5H116" />
        </svg>
        <img src={logoUrl} alt="" className="relative h-5 w-5" />
      </button>
      <div className="min-w-0 flex-1 border-t border-edge" />
    </div>
  );
}
