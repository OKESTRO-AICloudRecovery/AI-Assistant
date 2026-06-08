import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import NodesManager from "./NodesManager";
import ClusterImport from "./ClusterImport";

export const dynamic = "force-dynamic";

export default async function NodesPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const nodes = await prisma.node.findMany({
    where: { ownerId: session.userId },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });

  return (
    <div className="wms-page wms-page--wide">
      <h1>노드 관리</h1>
      <p className="nodes-manager__hint">
        호스트(IP/hostname), 쿠버네티스 클러스터, Deployment 단위로 노드를 등록해두면
        홈의 상태 그리드에 표시되고, 들어오는 알람을 자동으로 매칭합니다.
        쿠버네티스라면 아래 &quot;클러스터 자동 가져오기&quot; 로 한 번에 등록할 수도 있습니다.
      </p>
      <ClusterImport />
      <NodesManager initialNodes={nodes.map(serialize)} />
    </div>
  );
}

function serialize(n: {
  id: number;
  kind: string;
  name: string;
  group: string | null;
  ip: string | null;
  hostname: string | null;
  cluster: string | null;
  namespace: string | null;
}) {
  return {
    id: n.id,
    kind: n.kind,
    name: n.name,
    group: n.group,
    ip: n.ip,
    hostname: n.hostname,
    cluster: n.cluster,
    namespace: n.namespace,
  };
}
