"use client";

import { computeLimitIx, createLeagueIx, leaguePda } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";
import { Modal } from "@/components/Modal";
import { buildCreateParams, CREATE_RACE_LAMPORTS, parseStartMinutes, PRESETS, randomLeagueId, RACE_DEFAULTS, type PresetId } from "@/lib/createRace";
import { useChainClock } from "@/lib/hooks/useChainClock";
import { useSolBalance } from "@/lib/hooks/useSolBalance";
import { sendTx, toUserFacing, type TxStatus } from "@/lib/tx";
import { SOL_FAUCET_URL } from "./GetStarted";

/** `create_league` creates a 7 KB account, the vault and moves SOL: it needs more than the default 200k compute units (the client builder says about 300k). */
const CREATE_COMPUTE_UNITS = 300_000;

const BUSY_LABEL: Record<TxStatus | "preparing", string> = {
  preparing: "Preparing",
  pricing: "Preparing",
  signing: "Approve in your wallet",
  sending: "Sending",
  confirming: "Confirming",
};

const RULES: [label: string, value: string][] = [
  ["Buy-in", "10 mUSDC"],
  ["Max leverage", "20x"],
  ["Maintenance margin", "2.5%"],
  ["Cut at each checkpoint", "Bottom 25%"],
  ["Your fee from the pot", "5%"],
  ["Survival market budget", "0.32 SOL"],
];

/**
 * Create a race: pick Sprint or Marathon, say when it starts, and send `create_league`. Everything else is fixed
 * (RACE_DEFAULTS). On success it opens the new league's page. Render it only while it is open.
 */
export function CreateRaceDialog({ onClose }: { onClose: () => void }) {
  const ids = { start: useId(), hint: useId(), error: useId() };
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const router = useRouter();
  const clock = useChainClock();
  const { lamports } = useSolBalance();
  const startInput = useRef<HTMLInputElement>(null);

  const [preset, setPreset] = useState<PresetId>("sprint");
  const [minutes, setMinutes] = useState("10");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<TxStatus | "preparing" | null>(null);
  const [failure, setFailure] = useState<{ message: string; signature?: string } | null>(null);

  const parsed = parseStartMinutes(minutes);
  const startError = touched && !parsed.ok ? parsed.error : null;
  const short = lamports !== null && lamports < CREATE_RACE_LAMPORTS;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!parsed.ok) {
      setTouched(true);
      startInput.current?.focus();
      return;
    }
    const creator = wallet.publicKey;
    if (!creator) {
      setVisible(true);
      return;
    }
    if (!clock.synced) {
      setFailure({ message: "Still reading the Solana clock, try again in a moment" });
      return;
    }
    const leagueId = randomLeagueId();
    const params = buildCreateParams({ preset, startMinutes: parsed.minutes, nowSecs: clock.nowSecs(), leagueId });
    setFailure(null);
    setBusy("preparing");
    try {
      await sendTx([createLeagueIx({ creator, params })], {
        wallet,
        connection,
        before: [computeLimitIx(CREATE_COMPUTE_UNITS)],
        onStatus: setBusy,
      });
    } catch (error) {
      const e = toUserFacing(error);
      setFailure({ message: e.message, signature: e.signature });
      setBusy(null);
      return;
    }
    onClose();
    router.push(`/league/${leaguePda(creator, leagueId).toBase58()}`);
  };

  const connected = !!wallet.publicKey;
  const label = busy ? BUSY_LABEL[busy] : connected ? "Create race" : "Connect a wallet to create";

  return (
    <Modal title="Create a race" onClose={onClose} dismissible={busy === null}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
        <fieldset className="m-0 min-w-0 border-0 p-0" disabled={busy !== null}>
          <legend className="mb-2 p-0 text-sm font-semibold text-muted">Race type</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {Object.values(PRESETS).map((p) => (
              <label key={p.id} className="relative block cursor-pointer">
                <input
                  type="radio"
                  name="preset"
                  value={p.id}
                  checked={preset === p.id}
                  onChange={() => setPreset(p.id)}
                  className="peer sr-only"
                />
                <span className="block rounded-xl border-2 border-rule bg-panel p-3.5 peer-checked:border-course peer-checked:bg-[#EEF2FF] peer-focus-visible:outline peer-focus-visible:outline-[3px] peer-focus-visible:outline-offset-2 peer-focus-visible:outline-finish">
                  <span className="block font-display text-2xl font-bold leading-none">{p.label}</span>
                  <span className="mt-1 block text-sm text-body">{p.blurb}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          <label htmlFor={ids.start} className="mb-1.5 block text-sm font-semibold text-muted">
            Start in (minutes)
          </label>
          <input
            id={ids.start}
            ref={startInput}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={minutes}
            disabled={busy !== null}
            aria-invalid={startError ? true : undefined}
            aria-describedby={startError ? ids.error : ids.hint}
            onChange={(e) => {
              setMinutes(e.target.value);
              setTouched(true);
            }}
            onBlur={() => setTouched(true)}
            className={`num min-h-11 w-full rounded-lg border-2 bg-panel px-3 text-base text-ink ${startError ? "border-short" : "border-rule"}`}
          />
          {startError ? (
            <p id={ids.error} role="alert" className="mb-0 mt-1.5 text-sm font-semibold text-short">
              {startError}
            </p>
          ) : (
            <p id={ids.hint} className="mb-0 mt-1.5 text-sm text-muted">
              Runners can join until then. Between 2 minutes and 7 days.
            </p>
          )}
        </div>

        <dl className="num m-0 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 rounded-xl bg-ground p-3.5 text-sm">
          {RULES.map(([term, value]) => (
            <div key={term} className="contents">
              <dt className="text-muted">{term}</dt>
              <dd className="m-0 text-right font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="m-0 text-sm text-body">
          Creating a race costs about 0.38 devnet SOL: 0.32 for the survival markets plus account rent. Buy-in, leverage and cuts are the same
          for everyone.
        </p>

        {short && (
          <p className="m-0 text-sm font-semibold text-short">
            This wallet has too little SOL to create a race.{" "}
            <a href={SOL_FAUCET_URL} target="_blank" rel="noopener noreferrer" className="underline">
              Get devnet SOL
            </a>
          </p>
        )}
        {failure && (
          <p role="alert" className="m-0 text-sm font-semibold text-short">
            {failure.message}
            {failure.signature && (
              <>
                {" "}
                <a href={`https://explorer.solana.com/tx/${failure.signature}?cluster=devnet`} target="_blank" rel="noopener noreferrer" className="underline">
                  View it on the explorer
                </a>
              </>
            )}
          </p>
        )}

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={busy !== null}
            className="inline-flex min-h-11 items-center justify-center rounded-[10px] border-2 border-rule bg-panel px-5 font-semibold text-ink hover:bg-ground disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type={connected ? "submit" : "button"}
            onClick={connected ? undefined : () => setVisible(true)}
            disabled={busy !== null || (connected && short)}
            aria-busy={busy !== null}
            className="inline-flex min-h-11 items-center justify-center rounded-[10px] bg-course px-6 py-2.5 font-bold text-white hover:bg-[#1a43d9] disabled:opacity-60"
          >
            {label}
          </button>
        </div>
      </form>
    </Modal>
  );
}
