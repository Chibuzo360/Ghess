import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export interface PieceSet { id: string; name: string; credit: string }
export interface BoardTheme {
  id: string; name: string;
  light: string; dark: string; // board tiles
  ground: string; surface: string; line: string; text: string; muted: string; // neutrals, about 70% of the screen
  accent: string; ink: string; // one muted accent for buttons and "mine", about 10%
  foe: string; // enemy marks
}

const HOLLOW = "Toan Hoang (MIT)";
const RHOS = "RhosGFX (CC0)";
export const PIECE_SETS: PieceSet[] = [
  { id: "anime", name: "Anime", credit: HOLLOW },
  { id: "clash", name: "Clash", credit: HOLLOW },
  { id: "attack", name: "Attack", credit: HOLLOW },
  { id: "stone", name: "Stone", credit: HOLLOW },
  { id: "hades", name: "Hades", credit: HOLLOW },
  { id: "halloween", name: "Halloween", credit: HOLLOW },
  { id: "cyborg", name: "Cyborg", credit: HOLLOW },
  { id: "apollo", name: "Apollo", credit: HOLLOW },
  { id: "artemis", name: "Artemis", credit: HOLLOW },
  { id: "hera", name: "Hera", credit: HOLLOW },
  { id: "juno", name: "Juno", credit: HOLLOW },
  { id: "jupiter", name: "Jupiter", credit: HOLLOW },
  { id: "mars", name: "Mars", credit: HOLLOW },
  { id: "minerva", name: "Minerva", credit: HOLLOW },
  { id: "venus", name: "Venus", credit: HOLLOW },
  { id: "classic", name: "Classic", credit: RHOS },
  { id: "wood", name: "Wood", credit: RHOS },
  { id: "flat", name: "Flat", credit: RHOS },
];

export const BOARD_THEMES: BoardTheme[] = [
  { id: "dusk", name: "Dusk", light: "#a7a5c6", dark: "#7f7da3", ground: "#15161d", surface: "#1e202b", line: "#2d303e", text: "#e9e9ef", muted: "#9496a9", accent: "#d9b45f", ink: "#1b1608", foe: "#cb6b61" },
  { id: "ink", name: "Ink", light: "#5c6285", dark: "#40466a", ground: "#11131a", surface: "#1a1d28", line: "#292d3c", text: "#e7e9f0", muted: "#8f94a8", accent: "#d9a566", ink: "#1c1409", foe: "#c9675d" },
  { id: "rose", name: "Rose", light: "#ecd5d9", dark: "#c3909c", ground: "#181416", surface: "#221c1f", line: "#342b2f", text: "#efe9ea", muted: "#a29699", accent: "#8fb79b", ink: "#0f1b13", foe: "#c4685c" },
  { id: "brown", name: "Walnut", light: "#efe2c4", dark: "#b98760", ground: "#17140f", surface: "#211d16", line: "#322c22", text: "#f0ebe0", muted: "#a39b8a", accent: "#8fb0cc", ink: "#0f1822", foe: "#c9675a" },
  { id: "meadow", name: "Meadow", light: "#e8e3c7", dark: "#7e9d5f", ground: "#131611", surface: "#1c2018", line: "#2b3126", text: "#ecefe4", muted: "#9ba292", accent: "#d8b25e", ink: "#1a1507", foe: "#c6685c" },
  { id: "sky", name: "Sky", light: "#e3edf3", dark: "#86a9c2", ground: "#121519", surface: "#1b1f25", line: "#2a303a", text: "#e8edf2", muted: "#939ba8", accent: "#dba56a", ink: "#1c1409", foe: "#c8695f" },
];

export interface Settings { pieces: string; board: string }
const DEFAULTS: Settings = { pieces: "anime", board: "dusk" };
const KEY = "ghess.settings";

function load(): Settings {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return DEFAULTS;
    const p = JSON.parse(raw);
    return {
      pieces: PIECE_SETS.some((s) => s.id === p.pieces) ? p.pieces : DEFAULTS.pieces,
      board: BOARD_THEMES.some((b) => b.id === p.board) ? p.board : DEFAULTS.board,
    };
  } catch {
    return DEFAULTS; // storage can be blocked or empty; the game must still work
  }
}

const Ctx = createContext<{ settings: Settings; set: (patch: Partial<Settings>) => void }>({ settings: DEFAULTS, set: () => {} });
export const useSettings = () => useContext(Ctx);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(load);
  useEffect(() => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      /* ignore */
    }
  }, [settings]);
  // the Minerva set brings its own lettering: Aktura for titles, Satoshi stays for reading
  useEffect(() => {
    document.documentElement.dataset.font = settings.pieces === "minerva" ? "aktura" : "";
  }, [settings.pieces]);
  useEffect(() => {
    const vars = boardVars(settings.board);
    for (const k of Object.keys(vars)) document.documentElement.style.setProperty(k, vars[k]);
  }, [settings.board]);
  return <Ctx.Provider value={{ settings, set: (patch) => setSettings((s) => ({ ...s, ...patch })) }}>{children}</Ctx.Provider>;
}

export function boardVars(boardId: string): Record<string, string> {
  const b = BOARD_THEMES.find((t) => t.id === boardId) ?? BOARD_THEMES[0];
  return {
    "--tile-light": b.light, "--tile-dark": b.dark,
    "--ground": b.ground, "--surface": b.surface, "--line": b.line, "--text": b.text, "--muted": b.muted,
    "--accent": b.accent, "--accent-ink": b.ink, "--foe": b.foe,
  };
}