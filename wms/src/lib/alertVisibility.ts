// 알람 → 노드 매칭을 기반으로, 한 사용자에게 보이는 알람을 결정한다.
//
// 정책:
//   1) 알람이 하나라도 "그 사용자가 소유한 노드"에 매칭되면 보인다.
//   2) 알람이 다른 사용자의 노드에만 매칭되면 안 보인다.
//   3) 어떤 노드에도 매칭되지 않는 알람은 모두에게 보인다 (안전망 — 누구도 못 보면 운영상 위험).
//
// alerts 양이 적다는 전제로 메모리에서 처리한다. 대량화될 경우 알람 webhook 시점에
// owner_id 를 미리 채워두는 컬럼 방식으로 옮기는 게 자연스럽다.

import { prisma } from "./prisma";
import { extractLabels, matchAlertToNode, NODE_KINDS, type NodeKind, type NodeRow } from "./nodes";

type AlertLite = { id: number; instance: string; labels: string | null };

// 모든 알람을 보고, 그 중 user 에게 보여줘야 하는 id 집합을 반환한다.
export async function filterAlertsForOwner(
  alerts: AlertLite[],
  ownerId: string,
): Promise<Set<number>> {
  const allNodes = await prisma.node.findMany({
    where: { kind: { in: NODE_KINDS } },
    select: {
      id: true,
      kind: true,
      name: true,
      group: true,
      ip: true,
      hostname: true,
      cluster: true,
      namespace: true,
      ownerId: true,
    },
  });

  const ownerNodes: NodeRow[] = [];
  const otherNodes: NodeRow[] = [];
  for (const n of allNodes) {
    const row: NodeRow = {
      id: n.id,
      kind: n.kind as NodeKind,
      name: n.name,
      group: n.group,
      ip: n.ip,
      hostname: n.hostname,
      cluster: n.cluster,
      namespace: n.namespace,
      ownerId: n.ownerId,
    };
    if (row.ownerId === ownerId) ownerNodes.push(row);
    else otherNodes.push(row);
  }

  const visible = new Set<number>();
  for (const a of alerts) {
    const labels = extractLabels({ labels: a.labels, instance: a.instance });
    const hitOwner = ownerNodes.some((n) => matchAlertToNode(n, labels));
    if (hitOwner) {
      visible.add(a.id);
      continue;
    }
    const hitOther = otherNodes.some((n) => matchAlertToNode(n, labels));
    // 어떤 노드에도 매칭되지 않는 알람은 안전망으로 모두에게 표시.
    if (!hitOther) visible.add(a.id);
  }
  return visible;
}

// 단건 — 알람 상세 페이지에서 권한 체크에 사용.
export async function isAlertVisibleToOwner(
  alert: AlertLite,
  ownerId: string,
): Promise<boolean> {
  const set = await filterAlertsForOwner([alert], ownerId);
  return set.has(alert.id);
}
