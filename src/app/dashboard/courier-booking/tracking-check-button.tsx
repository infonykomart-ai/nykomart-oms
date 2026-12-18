"use client";

import { useActionState } from "react";
import { refreshShipmentTracking, type ShipmentCheckState } from "./tracking-actions";

const initialState: ShipmentCheckState = { error: null, message: null };

// Per-row "Check" button on Track Shipments — polls the courier's tracking
// API for this shipment's AWB and refreshes the page status.
export function TrackingCheckButton({ shipmentId }: { shipmentId: string }) {
  const [state, formAction, pending] = useActionState(refreshShipmentTracking, initialState);

  return (
    <form action={formAction} className="print:hidden">
      <input type="hidden" name="shipment_id" value={shipmentId} />
      <button
        type="submit"
        disabled={pending}
        title={state.error ?? state.message ?? "Check courier tracking now"}
        className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
      >
        {pending ? "Checking…" : "🔄 Check"}
      </button>
      {state.error && <div className="mt-1 max-w-[220px] text-[10px] leading-tight text-red-600">{state.error}</div>}
      {state.message && !state.error && (
        <div className="mt-1 max-w-[220px] text-[10px] leading-tight text-slate-500">{state.message}</div>
      )}
    </form>
  );
}
