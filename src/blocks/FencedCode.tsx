import type { ReactNode } from "react";
import { CodeBlock } from "./CodeBlock";
import { CopyButton } from "./CopyButton";

/** The code well's look, shared with HtmlFence, which lays out its own corner. */
export const FENCE_CODE_CLASS = "overflow-x-auto rounded-sm bg-well py-1.5 pl-2 pr-8 text-[14px] text-gray-200";

/** A fenced block in a reply: highlighted code with a copy button in its
 *  corner. `badge` sits next to the copy button, over the code's top-right. */
export function FencedCode({ code, lang, badge }: { code: string; lang: string; badge?: ReactNode }) {
  return (
    <div className="relative my-1">
      <CodeBlock
        code={code}
        lang={lang}
        className={FENCE_CODE_CLASS}
      />
      {badge}
      <CopyButton text={code} label="Copy code" className="absolute right-1 top-1" />
    </div>
  );
}
