import { useEffect, useRef } from "react";

/** The list over an input: slash commands or completions. The input keeps the
 *  keyboard and names the picked one through `aria-activedescendant`. */
export function OptionList({ id, commands, items, index, onPick }: {
  id: string;
  /** Slash commands, whose note is a sentence. */
  commands?: boolean;
  items: { label: string; note: string }[];
  index: number;
  onPick: (i: number) => void;
}) {
  const picked = useRef<HTMLLIElement>(null);
  useEffect(() => {
    picked.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  return (
    <ul id={id} role="listbox" aria-label={commands ? "Commands" : "Completions"} className="absolute bottom-full left-0 z-20 mb-1 max-h-60 w-full overflow-auto rounded-lg border border-edge bg-panel shadow-lg">
      {items.map((it, i) => (
        <li
          key={`${it.label}-${i}`}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === index}
          ref={i === index ? picked : undefined}
          onMouseDown={(e) => { e.preventDefault(); onPick(i); }}
          className={`flex cursor-pointer items-center gap-2 px-2 py-1 text-xs ${
            i === index ? "bg-accent/30 text-accent" : "text-gray-200 hover:bg-edge"
          }`}
        >
          <span className={commands ? "max-w-[75%] shrink-0 truncate font-mono" : "flex-1 truncate font-mono"}>{it.label}</span>{" "}
          <span className={commands ? "min-w-0 flex-1 truncate text-right text-[11px] text-muted" : "shrink-0 text-[10px] text-muted"}>{it.note}</span>
        </li>
      ))}
    </ul>
  );
}
