"use client";

import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useMemo, type ReactNode } from "react";
import { RaceView } from "@/components/league/RaceView";
import { useChainClock } from "@/lib/hooks/useChainClock";
import { useFunds } from "@/lib/hooks/useFunds";
import { useLeague } from "@/lib/hooks/useLeague";
import { usePrices } from "@/lib/hooks/usePrices";

function Message({ title, children }: { title?: string; children?: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-[1360px] px-4 pb-14 pt-10 sm:px-8">
      {title && <h1 className="m-0 mb-3 font-display text-[44px] font-extrabold leading-none">{title}</h1>}
      <div className="max-w-[560px] text-body">{children}</div>
    </main>
  );
}

function parseKey(text: string | undefined): PublicKey | null {
  if (!text) return null;
  try {
    return new PublicKey(text);
  } catch {
    return null;
  }
}

/** One race: `/league/<league account address>`. Reads it every 2 s and shows the view for its state. */
export default function LeaguePage() {
  const params = useParams<{ pk: string }>();
  const pk = params?.pk;
  const address = useMemo(() => parseKey(pk), [pk]);
  const { league, marks, notFound, loading, error, refresh } = useLeague(pk);
  const { prices } = usePrices();
  const clock = useChainClock({ tickMs: 1000 }); // re-render every second: the countdowns and the "is it due" gates follow the chain clock
  const funds = useFunds();

  if (notFound || !address) {
    return (
      <Message title="We could not find this race">
        <p className="mt-0">There is no race at this address.</p>
        <Link href="/" className="font-semibold">
          Back to all races
        </Link>
      </Message>
    );
  }
  if (!league) {
    return (
      <Message>
        <p className="m-0" role={error && !loading ? undefined : "status"}>
          {error && !loading ? "The race could not be loaded. We will keep trying." : "Loading the race"}
        </p>
      </Message>
    );
  }
  return <RaceView address={address} league={league} marks={marks} prices={prices} clock={clock} funds={funds} onChanged={() => void refresh()} />;
}
