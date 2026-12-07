const STEPS = [
  { n: "1", title: "Buy in", body: "Pay 10 test USDC and get 10,000 chips, the same stack as everyone else." },
  { n: "2", title: "Trade", body: "Go long or short on SOL, BTC or ETH. Trade at least 10,000 chips in every stage, or you are cut first." },
  { n: "3", title: "Make the cut", body: "At each checkpoint the idle runners go first, then the bottom quarter. Getting liquidated also puts you out." },
  { n: "4", title: "Split the pot", body: "After the last checkpoint, everyone still racing shares the pot by final chips." },
] as const;

export function HowItWorks() {
  return (
    <section aria-labelledby="how-heading">
      <h2 id="how-heading" className="m-0 mb-[18px] font-display text-[40px] font-bold leading-tight">
        How a race works
      </h2>
      <ol className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-4 p-0">
        {STEPS.map((step) => (
          <li key={step.n} className="rounded-[14px] border border-line bg-panel p-5">
            <span aria-hidden="true" className="font-display text-[44px] font-semibold leading-none text-course">
              {step.n}
            </span>
            <h3 className="mb-1.5 mt-2 text-lg font-bold">{step.title}</h3>
            <p className="m-0 text-body">{step.body}</p>
          </li>
        ))}
      </ol>
      <p className="mb-0 mt-4 text-body">
        Watching instead? Bet YES or NO on whether a runner makes it to the finish.
      </p>
    </section>
  );
}
