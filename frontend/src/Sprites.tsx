import mineSrc from "./assets/traps/mine.png";
import snareSrc from "./assets/traps/snare.png";
import venomSrc from "./assets/traps/venom.png";
// Unit art comes from the chosen piece set (see pieces.ts). Trap icons, crown and skull stay as small SVGs.
import { MINE, SNARE } from "./rules";
import { pieceSrc } from "./pieces";
import { useSettings } from "./settings";

export function Token({ type, side, selected }: { type: number; side: "mine" | "foe"; selected?: boolean }) {
  const { settings } = useSettings();
  const src = pieceSrc(settings.pieces, side === "mine" ? "w" : "b", type);
  return (
    <span className={`token ${side}${selected ? " selected" : ""}`}>
      <img src={src} alt="" draggable={false} />
    </span>
  );
}

/** A trap marker. Only its owner ever sees one, until it is sprung. */
export function TrapIcon({ kind, used }: { kind: number; used?: boolean }) {
  const src = kind === MINE ? mineSrc : kind === SNARE ? snareSrc : venomSrc;
  return <img src={src} alt="" draggable={false} className={"trapicon" + (used ? " used" : "")} />;
}

export function Crown() {
  return (
    <svg viewBox="0 0 24 24" className="crown">
      <path d="M3 18h18l1-11-5 4-5-7-5 7-5-4z" fill="#f2c14e" stroke="#7a5a10" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

export function Skull() {
  return (
    <svg viewBox="0 0 64 64" className="sprite skull">
      <path d="M32 12c-11 0-18 8-18 18 0 6 3 10 7 12v8h7v-5h8v5h7v-8c4-2 7-6 7-12 0-10-7-18-18-18z" fill="#cfd6e0" opacity=".85" />
      <circle cx="25" cy="30" r="4.5" fill="#1b2230" />
      <circle cx="39" cy="30" r="4.5" fill="#1b2230" />
    </svg>
  );
}