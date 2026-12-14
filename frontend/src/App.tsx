import { useState } from "react";
import Game from "./Game";
import { Home } from "./screens/Home";
import { Customize } from "./screens/Customize";
import { Rules } from "./screens/Rules";
import { SettingsProvider, boardVars, useSettings } from "./settings";

type View = "home" | "game" | "online" | "customize" | "rules";

function Shell() {
  const { settings } = useSettings();
  const [view, setView] = useState<View>(() => {
    const q = new URLSearchParams(window.location.search);
    return q.get("scene") ? "game" : ((q.get("view") as View) || "home");
  });
  const home = () => setView("home");
  return (
    <div className="app" style={boardVars(settings.board)}>
      {view === "home" && <Home go={setView} />}
      {view === "customize" && <Customize back={home} />}
      {view === "rules" && <Rules back={home} />}
      {view === "game" && <Game onExit={home} />}
      {view === "online" && <Game online onExit={home} />}
      <footer className="disclaimer">This project is not audited, endorsed or operated by Zama. Use at your own risk.</footer>
    </div>
  );
}

export default function App() {
  return (
    <SettingsProvider>
      <Shell />
    </SettingsProvider>
  );
}
