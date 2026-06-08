import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import {
  listNodesWithStatus,
  type NodeView,
} from "@/lib/nodes";
import NodesView from "./NodesView";
import AutoRefresh from "./alerts/AutoRefresh";

export const dynamic = "force-dynamic";

// 홈 = 노드 상태 그리드 메인.
// 등록된 노드가 0건이면 안내 박스를 보여주고 /nodes 로 유도.
export default async function Home() {
  const session = await getSession();
  if (!session) redirect("/login");

  const nodes = await listNodesWithStatus(session.userId);

  return (
    <>
      {nodes.length === 0 ? (
        <EmptyState />
      ) : (
        <NodesView nodes={serializeNodes(nodes)} />
      )}
      <AutoRefresh intervalMs={5000} />
    </>
  );
}

function EmptyState() {
  return (
    <div className="wms-page wms-page--wide">
      <h1>노드 상태</h1>
      <div className="nodes-empty">
        등록된 노드가 없습니다. <Link href="/nodes">노드 관리</Link>에서 노드를 추가하세요.
      </div>
    </div>
  );
}

// Date 객체를 그대로 client component 에 넘기면 직렬화 경고가 나므로 ISO 문자열로 변환.
type SerializedNode = Omit<NodeView, "activeAlerts" | "recentResolved"> & {
  activeAlerts: SerializedAlert[];
  recentResolved: SerializedAlert[];
};

type SerializedAlert = {
  id: number;
  name: string;
  severity: string;
  status: string;
  instance: string;
  koSummary: string | null;
  createdAt: string;
  updatedAt: string;
};

function serializeNodes(nodes: NodeView[]): SerializedNode[] {
  return nodes.map((n) => ({
    ...n,
    activeAlerts: n.activeAlerts.map(serializeAlert),
    recentResolved: n.recentResolved.map(serializeAlert),
  }));
}

function serializeAlert(a: NodeView["activeAlerts"][number]): SerializedAlert {
  return {
    id: a.id,
    name: a.name,
    severity: a.severity,
    status: a.status,
    instance: a.instance,
    koSummary: a.koSummary,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}
