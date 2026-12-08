// 2026-10-01 — TeamOffice's "Daily Report" menu entry: one date, every
// report type that makes sense for a single day (Day Performance with
// Late IN / Early OUT, Present, IN/OUT, Absent, Late IN, Early IN/OUT,
// Overtime, Half Day, Mis Punch), company/employee scoped, exportable via
// the shared ExportBar (PDF/Excel/Word/CSV). Thin wrapper — all loading
// and rendering lives in RangeReportPage.
import { RANGE_REPORT_TYPES } from "@/lib/attendance/range-report";
import { RangeReportPage } from "../range-report-page";
import { OmsDaySection } from "./oms-day-section";

export default async function DailyReportPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // 2026-12-08 — the automatic OMS work report lives ON this page, under the
  // attendance figures and sharing the same date/company/employee filters —
  // no separate report page. Attendance answers "who was present", this half
  // answers "what OMS work got done".
  return (
    <div>
      <RangeReportPage
        searchParams={searchParams}
        mode="date"
        basePath="/dashboard/attendance/admin/daily-report"
        heading="Daily Report"
        reportTypes={RANGE_REPORT_TYPES}
        defaultReport="day"
      />
      <OmsDaySection searchParams={searchParams} />
    </div>
  );
}
