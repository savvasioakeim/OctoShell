import type { ComponentType } from "react";

/** A picture drawn for the default theme. The others show an icon in their own
 *  accent, or the picture's outline when there is no icon for it. styles.css has
 *  one of the two on, so a change of theme needs nothing from here. The words are
 *  the button's. */
export function Neon({ src, Icon, tile, className }: {
  src: string;
  Icon?: ComponentType<{ className?: string }>;
  /** A button of its own, which needs an edge. */
  tile?: boolean;
  className: string;
}) {
  return (
    <>
      <img src={src} alt="" className={`only-neon ${className}`} />
      {Icon ? (
        <span aria-hidden className={`only-themed items-center justify-center ${tile ? "border border-accent/60 text-sm" : ""} text-accent ${className}`}><Icon /></span>
      ) : (
        <span aria-hidden className={`only-themed bg-accent ${className}`} style={{ mask: `url("${src}") center / contain no-repeat` }} />
      )}
    </>
  );
}
