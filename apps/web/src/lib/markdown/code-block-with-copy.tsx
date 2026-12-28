import { Check, Copy } from "lucide-react";
import { type ComponentPropsWithoutRef, useEffect, useRef, useState } from "react";
import { copyVisible } from "./copy-visible";

export function CodeBlockWithCopy({ children, ...preProps }: ComponentPropsWithoutRef<"pre">) {
  const pre = useRef<HTMLPreElement>(null);
  const revision = useRef(0);
  const committedChildren = useRef(children);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    committedChildren.current = children;
    setStatus("idle");
    return () => {
      revision.current++;
      clearTimeout(timer.current);
    };
  }, [children]);

  async function onCopy() {
    const seq = ++revision.current;
    clearTimeout(timer.current);
    setStatus("idle");
    let ok = false;
    try {
      ok = await copyVisible(pre.current, navigator.clipboard);
    } catch {
      /* denied */
    }
    if (seq !== revision.current || !Object.is(committedChildren.current, children)) return;
    setStatus(ok ? "copied" : "failed");
    timer.current = setTimeout(() => {
      if (seq === revision.current) setStatus("idle");
    }, 1600);
  }

  return (
    <div className="min-w-0 rounded-[var(--radius-md)] bg-background">
      <div className="flex items-center justify-end gap-2 px-2 pt-1">
        <span role="status" className={status === "failed" ? "text-xs" : "sr-only"}>
          {status === "failed"
            ? "コピーできませんでした"
            : status === "copied"
              ? "コピーしました"
              : ""}
        </span>
        <button
          type="button"
          aria-label="コードをコピー"
          onClick={onCopy}
          className="inline-flex min-h-8 min-w-8 items-center justify-center rounded focus-visible:outline"
        >
          {status === "copied" ? (
            <Check aria-hidden="true" size={16} />
          ) : (
            <Copy aria-hidden="true" size={16} />
          )}
        </button>
      </div>
      <pre {...preProps} ref={pre}>
        {children}
      </pre>
    </div>
  );
}
