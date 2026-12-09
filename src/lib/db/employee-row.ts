import type { Database } from "@/types/database";

/**
 * 2026-12-09a — the employees row as the typed client sees it. Used by reads
 * that pick their column list at runtime (with/without date_of_leaving on a
 * database where that migration is not applied yet); supabase-js cannot parse
 * a runtime string, so `.returns<EmployeeRow>()` supplies the type instead.
 */
export type EmployeeRow = Database["public"]["Tables"]["employees"]["Row"];
