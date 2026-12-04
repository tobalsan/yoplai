import { Teams } from "../Teams";
import { AdminGatewayVisit, useAdminGateway } from "./AdminGatewayVisit";
import AdminLayout from "./AdminLayout";

export default function AdminTeamsPage() {
  const gateway = useAdminGateway();
  return <AdminLayout title="Teams" description="Organize agents and users into teams.">
    <AdminGatewayVisit gateway={gateway} localRedirect="/agents">
      {(visit) => <Teams embedded gateway={visit.gateway} requester={visit.requester} />}
    </AdminGatewayVisit>
  </AdminLayout>;
}
