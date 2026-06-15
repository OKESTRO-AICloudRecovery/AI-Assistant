import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { readConnInfo } from "@/lib/clusterConn";
import NodesManager from "./NodesManager";
import RegisterTarget from "./RegisterTarget";
import ClusterTargets, { type ClusterTarget } from "./ClusterTargets";

export const dynamic = "force-dynamic";

export default async function NodesPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const nodes = await prisma.node.findMany({
    where: { ownerId: session.userId },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });

  // cluster 종류 노드의 접속정보 요약(시크릿 제외)을 패널로 전달.
  const targets: ClusterTarget[] = nodes
    .filter((n) => n.kind === "cluster")
    .map((n) => ({
      id: n.id,
      name: n.name,
      group: n.group,
      conn: readConnInfo(n.metadata),
    }));

  return (
    <div className="wms-page wms-page--wide">
      <h1>노드 관리</h1>
      <p className="nodes-manager__hint">
        등록 순서: <strong>① 관측 대상(환경) 등록</strong> → <strong>② 접속정보 확인</strong> →{" "}
        <strong>③ 노드/워크로드 등록</strong>. 등록한 노드는 홈 상태 그리드에 표시되고 들어오는 알람과
        자동으로 매칭됩니다.
      </p>

      <NodesStep
        n={1}
        title="관측 대상(환경) 등록"
        desc="인프라 유형을 고르면 그에 맞는 등록 방식이 열립니다."
      >
        <RegisterTarget />
      </NodesStep>

      <NodesStep
        n={2}
        title="관측 대상 접속정보"
        desc="MCP 가 cluster 인자로 찾는 대상별 Prometheus/Loki/K8s 접속정보입니다."
      >
        <ClusterTargets targets={targets} />
      </NodesStep>

      <NodesStep
        n={3}
        title="노드 직접 추가 / 관리"
        desc="호스트·워크로드를 수동 등록하고, 등록된 노드를 검색·관리합니다."
      >
        <NodesManager initialNodes={nodes.map(serialize)} />
      </NodesStep>
    </div>
  );
}

function NodesStep({
  n,
  title,
  desc,
  children,
}: {
  n: number;
  title: string;
  desc?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="nodes-step">
      <header className="nodes-step__head">
        <span className="nodes-step__num" aria-hidden>{n}</span>
        <div>
          <h2 className="nodes-step__title">{title}</h2>
          {desc && <p className="nodes-step__desc">{desc}</p>}
        </div>
      </header>
      <div className="nodes-step__body">{children}</div>
    </section>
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
