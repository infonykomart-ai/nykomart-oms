import { redirect } from "next/navigation";

// 2026-12-09 — one page for attendance and tasks. The Task Work UI (My Tasks,
// Assign a Task, Tasks I Assigned) already renders on /dashboard/attendance,
// and capability-info.ts stopped giving Tasks its own sidebar tile in 2026-08.
// This legacy route therefore only sends old bookmarks and notification links
// to that single page, so nobody lands on a second, duplicate task screen.
export default function TasksPage() {
  redirect("/dashboard/attendance");
}
