import type { ReactNode } from "react";
import { BOARD } from "../rules";

/** A small non-interactive board. `cell` decides what each tile shows. */
export function MiniBoard({ cell, className = "" }: { cell: (x: number, y: number) => { cls?: string; kids?: ReactNode }; className?: string }) {
  return (
    <div className={"board mini " + className} style={{ ["--n" as string]: BOARD }}>
      {Array.from({ length: BOARD * BOARD }).map((_, i) => {
        const x = i % BOARD, y = Math.floor(i / BOARD);
        const c = cell(x, y);
        return (
          <div key={i} className={["tile", (x + y) % 2 ? "dark" : "light", c.cls ?? ""].join(" ")}>
            {c.kids}
          </div>
        );
      })}
    </div>
  );
}
