// Resolves unit art. Piece sets live in src/assets/pieces/<set>/<w|b><K|Q|R|B|N|P>.webp.
// Your own Archer and Shield live in src/assets/custom (see the README there) and are found automatically.
import { ARCHER, BISHOP, KNIGHT, ROOK, SHIELD } from "./rules";

const sets = import.meta.glob("./assets/pieces/*/*.webp", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const custom = import.meta.glob("./assets/custom/*.{svg,png,webp}", { eager: true, query: "?url", import: "default" }) as Record<string, string>;

export type Side = "w" | "b";

function customUrl(name: string, side: Side): string | undefined {
  const key = Object.keys(custom).find((k) => /\/([^/]+)\.[a-z]+$/.exec(k)?.[1] === `${name}-${side}`);
  return key ? custom[key] : undefined;
}

export function codeFor(unit: number): "N" | "R" | "B" | "P" | "Q" {
  if (unit === KNIGHT) return "N";
  if (unit === ROOK) return "R";
  if (unit === BISHOP) return "B";
  if (unit === ARCHER) return "Q"; // stand-in until you draw your own Archer
  return "P";
}

export function pieceSrc(set: string, side: Side, unit: number): string {
  if (unit === SHIELD) {
    const own = customUrl("shield", side);
    if (own) return own;
  }
  if (unit === ARCHER) {
    const own = customUrl("archer", side);
    if (own) return own;
  }
  return sets[`./assets/pieces/${set}/${side}${codeFor(unit)}.webp`] ?? "";
}

/** The King sprite, only used for decoration on menus. It is never shown on the board, where the King is hidden. */
export function kingSrc(set: string, side: Side): string {
  return sets[`./assets/pieces/${set}/${side}K.webp`] ?? "";
}
export function queenSrc(set: string, side: Side): string {
  return sets[`./assets/pieces/${set}/${side}Q.webp`] ?? "";
}
