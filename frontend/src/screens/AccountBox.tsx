import { useEffect, useRef, useState } from "react";
import { formatEther } from "ethers";
import type { Account, Chain, OldKey } from "../chain/client";

const errText = (e: any): string => String(e?.shortMessage ?? e?.reason ?? e?.message ?? e).slice(0, 200);
const eth = (wei: bigint) => Number(formatEther(wei)).toFixed(4);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** The same page as another in-game account. An invite in the address is dropped unless `keepGame`. */
function accountUrl(index: number, keepGame = false) {
  const u = new URL(window.location.href);
  u.searchParams.set("view", "online");
  u.searchParams.set("acct", String(index));
  if (!keepGame) u.searchParams.delete("game");
  return u.toString();
}

/** The in-game account, shown in the top bar: balance and address, with top-up and withdraw in a dropdown. */
export function AccountBox({ chain, address, onError }: { chain: Chain; address: string; onError: (m: string | null) => void }) {
  const [bal, setBal] = useState<string>("…");
  const [amount, setAmount] = useState("0.02");
  const [dest, setDest] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [old, setOld] = useState<OldKey[]>([]);

  const copy = () => {
    void navigator.clipboard?.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const refresh = () => (chain.touch(), chain.balance()).then((b) => setBal(Number(formatEther(b)).toFixed(4))).catch(() => {});
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 8000);
    return () => clearInterval(t);
  }, [address]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = () => {
    void chain.accounts().then(setAccounts).catch(() => {});
    void chain.oldKeys().then(setOld).catch(() => {});
  };
  useEffect(() => {
    if (!open) return;
    list();
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  async function run(label: string, fn: () => Promise<unknown>) {
    onError(null);
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(null);
      void refresh();
      list();
    }
  }

  const low = Number(bal) < 0.004;
  return (
    <div className="wallet" ref={box}>
      <button className="btn" disabled={!!busy || !amount} title={`Send ${amount} Sepolia ETH to your game account`} onClick={() => void run("top", () => chain.topUp(amount))}>
        {busy === "top" ? "Waiting for wallet…" : "Fund wallet"}
      </button>
      <button className="walletbtn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <b className={low ? "low" : ""}>{bal} ETH</b>
        <span>{chain.owner ? `Account ${chain.index}` : "Guest"} · {short(address)}</span>
      </button>
      {open && (
        <div className="walletmenu">
          <div className="row">
            <h3>{chain.owner ? `In-game account ${chain.index}` : "Guest account"}</h3>
            <button className="addr" onClick={copy}>{address}<i>{copied ? "copied" : "copy"}</i></button>
            {low && <p className="small">Needs a little Sepolia ETH to play. Each move costs a tiny fraction of 0.001.</p>}
          </div>
          {chain.owner && (
            <div className="row">
              <h3>Your accounts</h3>
              <ul className="accounts">
                {accounts.map((a) => (
                  <li key={a.index} className={a.index === chain.index ? "on" : ""}>
                    <span>Account {a.index}<i>{short(a.address)}</i></span>
                    <b>{eth(a.balance)}</b>
                    {a.index === chain.index ? (
                      <em>this tab</em>
                    ) : (
                      <>
                        <button className="linkbtn" onClick={() => window.location.assign(accountUrl(a.index, true))}>Use</button>
                        <button className="linkbtn" onClick={() => window.open(accountUrl(a.index), "_blank")}>New tab</button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
              <button className="linkbtn" onClick={() => { chain.addAccount(); list(); }}>Add account</button>
            </div>
          )}
          {old.length > 0 && (
            <div className="row">
              <h3>Old keys in this browser with ETH</h3>
              <ul className="accounts">
                {old.map((k) => (
                  <li key={k.name}>
                    <span>{short(k.address)}</span>
                    <b>{eth(k.balance)}</b>
                    <button className="linkbtn" disabled={!!busy} onClick={() => void run(k.name, () => chain.recoverOld(k.name))}>
                      {busy === k.name ? "Sending…" : chain.externalAddress ? "Send to MetaMask" : "Move here"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="row">
            <h3>Connected wallet</h3>
            <span className="small">{chain.externalAddress || "MetaMask not connected yet. Fund will connect it."}</span>
          </div>
          <div className="row">
            <h3>Fund the in-game wallet</h3>
            <span className="small">Your wallet opens: pick the account that pays, then confirm. "Fund wallet" sends this amount.</span>
            <div className="joinrow">
              <input className="idbox" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="Amount of ETH" />
              <button className="btn" disabled={!!busy || !amount} onClick={() => void run("top", () => chain.topUp(amount))}>
                {busy === "top" ? "Waiting…" : "Fund"}
              </button>
            </div>
          </div>
          <div className="row">
            <h3>Withdraw</h3>
            <div className="joinrow">
              <input className="idbox" placeholder="Send to (blank = your MetaMask)" value={dest} onChange={(e) => setDest(e.target.value.trim())} aria-label="Withdraw to address" />
              <button className="btn ghost" disabled={!!busy} onClick={() => void run("out", async () => { await chain.withdraw(dest || undefined); })}>
                {busy === "out" ? "Sending…" : "All"}
              </button>
            </div>
          </div>
          <div className="row">
            <button className="btn ghost" onClick={() => void chain.disconnect().then(() => window.location.reload())}>Disconnect</button>
          </div>
          <div className="row">
            <button className="linkbtn" onClick={() => setKey(key ? null : chain.exportKey())}>{key ? "Hide the account key" : "Show the account key"}</button>
            {key && <code className="sharebox">{key}</code>}
            <p className="small">{chain.owner ? "Made from your MetaMask signature, so it comes back on any browser." : "This account lives only in this browser."} Test ETH only. Anyone who has the key controls it.</p>
          </div>
        </div>
      )}
    </div>
  );
}