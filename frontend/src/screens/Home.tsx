import { useSettings } from "../settings";
import { kingSrc } from "../pieces";

export function Home({ go }: { go: (s: "game" | "online" | "customize" | "rules") => void }) {
  const { settings } = useSettings();
  return (
    <div className="home">
      <img className="herok left" src={kingSrc(settings.pieces, "w")} alt="" draggable={false} />
      <img className="herok right" src={kingSrc(settings.pieces, "b")} alt="" draggable={false} />
      <div className="homecol">
        <h1 className="wordmark">Ghess</h1>
        <p className="lede">Both armies are in plain sight. Only one thing is hidden: which of your units is the King.</p>
        <nav className="menu">
          <button className="btn" onClick={() => go("online")}>Play on Sepolia</button>
          <button className="btn ghost" onClick={() => go("game")}>Practice vs bot</button>
          <button className="btn ghost" onClick={() => go("rules")}>How to play</button>
          <button className="btn ghost" onClick={() => go("customize")}>Customize</button>
        </nav>
        <p className="foot">Built on Zama FHEVM. Practice mode runs offline against a bot.</p>
      </div>
    </div>
  );
}
