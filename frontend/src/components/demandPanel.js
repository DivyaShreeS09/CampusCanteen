"use client";

import { useState } from "react";
import { Notice, Skeletons } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { counterName } from "@/lib/brand";

/** Workload by pickup slot. Slots are never capped; this is how staff plan instead. */
export default function DemandPanel() {
  const [data, setData] = useState(null);
  const poll = usePoll(async (signal) => {
    setData(await api("/api/staff/demand", { signal }));
  }, 30000);

  if (!data) return poll.error ? <Notice>{poll.error.message}</Notice> : <Skeletons count={1} height={160} />;

  return (
    <section className="panel" aria-labelledby="demand-title">
      <h2 id="demand-title">Today&apos;s demand by pickup slot</h2>
      {poll.error && <Notice tone="warning">{poll.error.message} These figures may be out of date.</Notice>}
      {data.slots.length === 0 ? <p className="sectionSub">No open orders for today.</p> : (
        <div className="tableWrap" tabIndex={0} role="region" aria-label="Demand by slot">
          <table className="dataTable">
            <thead>
              <tr><th>Slot</th><th>Counter</th><th>Total</th><th>To review</th><th>Awaiting payment</th><th>To prepare</th><th>Ready</th></tr>
            </thead>
            <tbody>
              {data.slots.map((s) => (
                <tr key={`${s.canteen}${s.slot}`}>
                  <th scope="row">{s.slot}</th><td>{counterName(s.canteen)}</td><td><strong>{s.total}</strong></td>
                  <td>{s.pending}</td><td>{s.awaitingPayment}</td><td>{s.toPrepare}</td><td>{s.ready}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data.kitchen.length > 0 && (
        <>
          <h2 className="spaced">Kitchen list (paid, not yet ready)</h2>
          <div className="row">
            {data.kitchen.map((k) => <span key={`${k.canteen}${k.name}`} className="amountChip">{k.name} ×{k.quantity} · {counterName(k.canteen)}</span>)}
          </div>
        </>
      )}
    </section>
  );
}
