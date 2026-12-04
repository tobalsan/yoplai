import { Teams } from "../Teams";
import AdminLayout from "./AdminLayout";

export default function AdminTeamsPage() {
  return <AdminLayout title="Teams" description="Organize agents and users into teams.">
    <Teams embedded />
  </AdminLayout>;
}
