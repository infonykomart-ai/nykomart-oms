// 2026-12-02 — the decision behind "bill save sahi kyu nahi hora".
//
// sendPurchaseBillInvoiceToFinance() used to trust the amount the browser
// prefilled. A stale prefill (or a half-booked invoice) posted a figure the
// bill never had, and the Bill Pass Register then showed money that did not
// exist — invoice 334 booked ₹48,364 against a ₹53,445 bill.
//
// The guard is cumulative on purpose: an invoice that is already partly in the
// ledger must be completable (postedSum + this form = invoice), while a form
// that would push the total past/under the bill is refused unless the admin
// explicitly confirms a reviewed figure (discount / short supply), which is then
// audited. Extracted here so the rule is unit-tested instead of living only
// inside a 200-line server action.
export type PostAmountInput = {
  /** The invoice's own total, from its item rows (₹, 2dp). */
  invoiceGross: number;
  /** What is already booked against this invoice in bill_pass_register (₹). */
  postedSum: number;
  /** What this submission is asking to post (₹). */
  enteredAmount: number;
  /** Admin ticked “Post this reviewed amount”. */
  reviewed: boolean;
  /** Item rows on the invoice — only used in the message. */
  itemCount: number;
};

export type PostAmountResult =
  | { ok: true; cumulativeTarget: number }
  | { ok: false; cumulativeTarget: number; gap: number; error: string };

const round2 = (n: number) => Math.round(n * 100) / 100;

export function checkPostAmount(input: PostAmountInput): PostAmountResult {
  const invoiceGross = round2(input.invoiceGross);
  const cumulativeTarget = round2(input.postedSum + input.enteredAmount);
  const gap = round2(invoiceGross - cumulativeTarget);

  // A paisa of rounding is not a mismatch.
  if (Math.abs(gap) <= 0.01 || input.reviewed) {
    return { ok: true, cumulativeTarget };
  }

  const items = `${input.itemCount} item${input.itemCount === 1 ? "" : "s"}`;
  const alreadyNote =
    input.postedSum > 0
      ? ` ₹${input.postedSum.toFixed(2)} of this invoice is already booked, so this form should carry ₹${round2(
          invoiceGross - input.postedSum
        ).toFixed(2)}.`
      : "";

  return {
    ok: false,
    cumulativeTarget,
    gap,
    error:
      `This invoice's ${items} add up to ₹${invoiceGross.toFixed(2)}, but ₹${cumulativeTarget.toFixed(2)} is being posted ` +
      `(${gap > 0 ? "short by" : "more by"} ₹${Math.abs(gap).toFixed(2)}).` +
      alreadyNote +
      ` Nothing on this bill was adjusted, so the Finance ledger would hold a figure the bill does not support.` +
      ` Post ₹${invoiceGross.toFixed(2)} in total, or tick “Post this reviewed amount” if the difference is agreed (discount / short supply).`,
  };
}
