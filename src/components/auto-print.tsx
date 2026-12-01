"use client";

// 2026-12-02 — "jo invoice no ke upar link sheet generate hoti hai vahi print,
// whatsaap, telegram, email, pdf, save pdf par aani chahiye": the statement's
// Print / PDF buttons open the bill's own report page with ?print=1, which
// renders this to fire the browser's print dialog once the A4 sheet has laid
// out. Saving as PDF from there is the same sheet the invoice number opens —
// no second document.
import { useEffect } from "react";

export function AutoPrint() {
  useEffect(() => {
    // One frame after mount so the logo/table layout is in place before the
    // print dialog snapshots the page.
    const timer = window.setTimeout(() => window.print(), 350);
    return () => window.clearTimeout(timer);
  }, []);
  return null;
}
