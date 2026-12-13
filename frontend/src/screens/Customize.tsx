import { BOARD_THEMES, PIECE_SETS, boardVars, useSettings } from "../settings";
import { kingSrc, pieceSrc, queenSrc } from "../pieces";
import { ARCHER, BISHOP, KNIGHT, ROOK, SHIELD, PAWN, occupant, newState } from "../rules";
import { Token } from "../Sprites";
import { MiniBoard } from "./MiniBoard";

const preview = newState(0, [], []);

export function Customize({ back }: { back: () => void }) {
  const { settings, set } = useSettings();
  const cur = PIECE_SETS.find((s) => s.id === settings.pieces)!;
  return (
    <div className="screen customize" style={boardVars(settings.board)}>
      <div className="screenhead">
        <button className="btn ghost" onClick={back}>Back</button>
        <h2>Customize</h2>
      </div>

      <div className="custgrid">
        <div>
          <MiniBoard
            className="live"
            cell={(x, y) => {
              const o = occupant(preview, { x, y });
              return { kids: o ? <div className="unit"><Token type={o.unit} side={o.player === 0 ? "mine" : "foe"} /></div> : null };
            }}
          />
          <p className="small">Art by {cur.credit}. Your Archer and Shield can be swapped for your own drawings (see src/assets/custom).</p>
        </div>

        <div className="pickers">
          <h3>Pieces</h3>
          <div className="setlist">
            {PIECE_SETS.map((s) => (
              <button key={s.id} className={"setcard" + (s.id === settings.pieces ? " on" : "")} onClick={() => set({ pieces: s.id })} aria-pressed={s.id === settings.pieces}>
                <span className="pair">
                  <img src={pieceSrc(s.id, "w", KNIGHT)} alt="" />
                  <img src={pieceSrc(s.id, "b", BISHOP)} alt="" />
                </span>
                <span>{s.name}</span>
              </button>
            ))}
          </div>

          <h3>Board</h3>
          <div className="swatches">
            {BOARD_THEMES.map((b) => (
              <button key={b.id} className={"swatch" + (b.id === settings.board ? " on" : "")} onClick={() => set({ board: b.id })} aria-pressed={b.id === settings.board}>
                <span className="sw" style={{ background: `linear-gradient(135deg, ${b.light} 50%, ${b.dark} 50%)` }} />
                {b.name}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
