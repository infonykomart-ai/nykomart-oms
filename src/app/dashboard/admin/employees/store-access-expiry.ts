// 2026-12-15 — temporary Store Access expiry rules, shared by the Employees
// page and the Store Access save action so they agree on what is active and
// what a save keeps. Kept pure so the date logic is testable without rendering.
export type StoreAccessGrant = {
  store_id: string;
  valid_until: string | null;
};

/** A grant is active through valid_until (inclusive). NULL = permanent. */
export function isStoreGrantActive(grant: StoreAccessGrant, today: string): boolean {
  return !grant.valid_until || grant.valid_until >= today;
}

/** Only grants that still give access today. */
export function activeStoreGrants(grants: StoreAccessGrant[], today: string): StoreAccessGrant[] {
  return grants.filter((grant) => isStoreGrantActive(grant, today));
}

/**
 * Build the rows a Store Access save should write.
 * - A new expiry date applies to every ticked store.
 * - "clear expiry" makes every ticked store permanent.
 * - Blank keeps each existing store's still-valid expiry, so a save does not
 *   silently turn temporary access permanent. A new or already-expired store
 *   starts permanent unless a new date is entered.
 */
export function buildStoreGrants({
  existing,
  storeIds,
  newExpiry,
  clearExpiry,
  today,
}: {
  existing: StoreAccessGrant[];
  storeIds: string[];
  newExpiry: string | null;
  clearExpiry: boolean;
  today: string;
}): StoreAccessGrant[] {
  const existingExpiry = new Map(existing.map((grant) => [grant.store_id, grant.valid_until ?? null]));
  return Array.from(new Set(storeIds)).map((store_id) => {
    if (newExpiry) return { store_id, valid_until: newExpiry };
    if (clearExpiry) return { store_id, valid_until: null };
    const previous = existingExpiry.get(store_id) ?? null;
    const keep = previous && previous >= today ? previous : null;
    return { store_id, valid_until: keep };
  });
}
