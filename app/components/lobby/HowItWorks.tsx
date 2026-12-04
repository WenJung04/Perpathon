const STEPS = [
  { n: "1", title: "Buy in", body: "Pay 10 test USDC and get 10,000 chips, the same stack as everyone else." },
  { n: "2", title: "Trade", body: "Go long or short on SOL, BTC or ETH. Trade at least 10,000 chips per stage to stay active." },
  { n: "3", title: "Make the cut", body: "At each checkpoint the bottom quarter is out. Getting liquidated also puts you out." },
  { n: "4", title: "Split the pot", body: "After checkpoint 4, everyone still racing shares the pot by final chips." },
] as const;

export function HowItWorks() {
  return (
    <section aria-labelledby="how-heading">
      <h2 id="how-heading" className="m-0 mb-[18px] font-display text-[40px] font-bold leading-tight">
        How a race works
      </h2>
      <ol className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-4 p-0">
        {STEPS.map((step) => (
          <li key={step.n} className="rounded-[14px] border-t-[6px] border-course bg-panel p-5">
            <span aria-hidden="true" className="num font-display text-[40px] font-extrabold leading-none text-course">
              {step.n}
            </span>
            <h3 className="mb-1.5 mt-2 text-lg font-bold">{step.title}</h3>
            <p className="m-0 text-body">{step.body}</p>
          </li>
        ))}
      </ol>
      <p className="mb-0 mt-4 text-body">
        Watching instead? Bet on any featured runner making it to the finish. Those markets settle from the race result, so nobody can fix
        them.
      </p>
    </section>
  );
}
