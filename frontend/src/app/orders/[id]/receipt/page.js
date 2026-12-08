"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import Layout from "@/components/layout";
import { Notice, PageHead, Skeletons } from "@/components/ui";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { useRequireRole } from "@/lib/session";
import { rupees, istDateTime, pickupLabel, STATUS_LABEL } from "@/lib/format";
import { BRAND, counterName } from "@/lib/brand";

export default function ReceiptPage() {
  const { id } = useParams();
  const user = useRequireRole("student");
  const [receipt, setReceipt] = useState(null);
  const { error } = usePoll(async (signal) => {
    setReceipt(await api(`/api/orders/${encodeURIComponent(id)}/receipt`, { signal }));
  }, 0, user ? id : null);

  const order = receipt?.order;
  const rows = order && [
    ["Order", `#${order.code}`],
    ["Customer", receipt.customer],
    ["Food counter", counterName(order.canteen)],
    ["Pickup", pickupLabel(order)],
    ["Placed (IST)", istDateTime(order.createdAt)],
    ["Paid (IST)", istDateTime(order.paidAt)],
    ["Order status", STATUS_LABEL[order.status]],
    ["Payment method", order.paymentMethod?.toUpperCase() || "—"],
    ["Razorpay order", receipt.razorpayOrderId || "—"],
    ["Transaction ID", receipt.transactionId || "—"],
    ...(receipt.refundId ? [["Refund ID", receipt.refundId]] : []),
  ];

  return (
    <Layout>
      <PageHead kicker="Receipt" title="Your receipt" />
      <Notice>{error?.message}</Notice>
      {!receipt && !error && <Skeletons count={1} height={300} />}
      {receipt && (
        <section className="panel medium">
          <div className="receiptBrand">
            {/* eslint-disable-next-line @next/next/no-img-element -- also printed */}
            <img src="/icon.png" alt="" width={52} height={52} />
            {BRAND.name}
          </div>
          <div className="tableWrap" tabIndex={0} role="region" aria-label="Receipt details">
            <table className="dataTable">
              <tbody>{rows.map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}</tbody>
            </table>
          </div>
          <h2 className="spaced">Items</h2>
          {order.items.map((i, index) => (
            <div className="rowBetween" key={index}>
              <span>{i.name} × {i.quantity}</span>
              <span>{rupees(i.unitPricePaise * i.quantity)}</span>
            </div>
          ))}
          <div className="rowBetween"><strong>Total ({receipt.currency})</strong><strong>{rupees(order.totalPaise)}</strong></div>
          <div className="row noPrint spaced">
            <button type="button" className="btn btn-primary" onClick={() => window.print()}>Print or save as PDF</button>
            <Link href="/orders" className="btn">Back to Orders</Link>
          </div>
        </section>
      )}
    </Layout>
  );
}
