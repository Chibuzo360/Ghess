import { Fragment } from "react";
import { ARCHER, BISHOP, KNIGHT, PAWN, ROOK, SHIELD, TYPE_NAMES, MAX_HP, ATK, UNITS, inReach, legalMoves, newState, same, TRAP_NAMES, TRAP_INFO, TURN_LIMIT, KILL_LIMIT, type State } from "../rules";
import { TrapIcon, Crown, Token } from "../Sprites";
import { boardVars, useSettings } from "../settings";
import { MiniBoard } from "./MiniBoard";

const BLURB: Record<number, string> = {
  [KNIGHT]: "Jumps in an L. Hits all 8 neighbours.",
  [ROOK]: "Slides up to 3, straight. Hits straight neighbours.",
  [BISHOP]: "Slides up to 3, diagonal. Hits diagonal neighbours.",
  [ARCHER]: "Steps 1. Shoots 2 to 3 tiles in a line.",
  [SHIELD]: "Steps 1 straight. Very tough. Hits all 8 neighbours.",
  [PAWN]: "Steps 1 straight, any direction. Hits all 8 neighbours.",
};
const HOME = { x: 3, y: 4 };
/** An empty board with just this unit on it, so the diagram comes straight from the real rules. */
function lone(unit: number): State {
  const s = newState(0, [], []);
  const units = s.units.map((side, p) => side.map((u, i) => (p === 0 && i === (unit === PAWN ? 5 : unit) ? { ...u, ...HOME, hp: MAX_HP[i] } : { ...u, hp: 0 }))) as State["units"];
  return { ...s, units };
}

function Diagram({ unit }: { unit: number }) {
  const s = lone(unit);
  const idx = unit === PAWN ? 5 : unit;
  const moves = legalMoves(s, 0, idx);
  return (
    <MiniBoard
      cell={(x, y) => {
        const p = { x, y };
        if (same(p, HOME)) return { kids: <div className="unit"><Token type={idx} side="mine" /></div> };
        const mv = moves.some((m) => same(m, p));
        const hit = inReach(idx, HOME, p);
        if (mv && hit) return { cls: "d-move d-hit" };
        return { cls: mv ? "d-move" : hit ? "d-hit" : "" };
      }}
    />
  );
}

export function Rules({ back }: { back: () => void }) {
  const { settings } = useSettings();
  const types = [KNIGHT, ROOK, BISHOP, ARCHER, SHIELD, PAWN];
  return (
    <div className="screen rules" style={boardVars(settings.board)}>
      <div className="screenhead">
        <button className="btn ghost" onClick={back}>Back</button>
        <h2>How to play</h2>
      </div>

      <section className="prose">
        <h3>The idea</h3>
        <p>Each side fields eight units, all visible. Before the game you pick 2 special units from the five below. Every other unit you field is a Pawn. One of your eight is secretly the King, picked at random by the contract. Only you can see which. Kill the enemy King and you win. The catch: you do not know which enemy unit to hunt.</p>
        <p>When a unit dies, the chain answers one question for everyone: was it the King? Nothing else about it is revealed.</p>
      </section>

      <section>
        <h3>The units</h3>
        <p className="small legend"><i className="lg move" /> where it can move <i className="lg hit" /> what it can hit from where it stands</p>
        <div className="unitgrid">
          {types.map((t) => {
            const idx = t === PAWN ? 5 : t;
            return (
              <figure key={t} className="unitcard">
                <Diagram unit={t} />
                <figcaption>
                  <b>{TYPE_NAMES[idx]}</b> <em>{MAX_HP[idx]} HP, {ATK[idx]} damage</em>
                  <span>{BLURB[t]}</span>
                </figcaption>
              </figure>
            );
          })}
        </div>
        <p className="small">The Pawns are not a pick: you always get six. A unit attacks by moving and striking in the same turn, or by striking from where it stands.</p>
      </section>

      <section className="prose">
        <h3>{KILL_LIMIT} kills each</h3>
        <p>Your units can finish off only {KILL_LIMIT} enemies. After that your attacks still hurt, but stop at 1 HP. Traps can still kill, and their kills do not count.</p>
        <p>Running out does not lose you the game: protect your King and let the enemy waste their kills. When both sides have run out and both Kings still stand, the side with more total HP wins, and equal HP is a draw.</p>
      </section>

      <section className="prose">
        <h3>Hidden traps</h3>
        <p>Before the game you hide three traps in the middle four rows. They are encrypted, so neither the enemy nor the contract can read them. A trap only fires when an enemy unit stands on it, and you choose when to spring it on your turn.</p>
        <p><b>Bluff check.</b> Once on your turn you may check an enemy unit that is not on a trap. To them it looks like any other check, until it comes up empty.</p>
        <ul className="trapkey">
          {[0, 1, 2].map((i) => (
            <li key={i}><TrapIcon kind={i} /><span><b>{TRAP_NAMES[i]}</b> {TRAP_INFO[i]}</span></li>
          ))}
        </ul>
        <p>A sprung trap is revealed. Traps that are never sprung stay secret to the end.</p>
      </section>

      <section className="prose">
        <h3>The storm and the clock</h3>
        <p>After 20 turns a storm moves in from the board edge and hurts units standing there by 1 HP, never below 1. It surges once more later. It never blocks a tile, so you can always walk out.</p>
        <p>Each side gets {TURN_LIMIT} turns. If nobody has found the King by then, the side with more total HP wins.</p>
        <p className="kingnote"><Crown /><span>Your own King shows a crown on your screen only.</span></p>
      </section>
    </div>
  );
}