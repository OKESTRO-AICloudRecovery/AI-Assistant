import { prisma } from "@/lib/prisma";

// 알람 인입 시 소유 계정을 정한다.
// 고객사 Prometheus 의 external_labels 에 박힌 account(= 그 고객사 WMS 계정 User.id = ULID)를
// 알람 labels 에서 꺼내, 실제 존재하는 계정일 때만 ownerId 로 인정한다.
//
//   - labels.account 없음            → null (미태그 알람: 노드 매칭으로만 표시)
//   - labels.account 가 없는 계정     → null (위조/오타 방어: 매칭 안 되면 소유 미지정)
//   - labels.account 가 존재하는 계정 → 그 User.id
//
// labels 는 인입 body 의 원본 객체(또는 JSON 문자열)일 수 있어 둘 다 받는다.
export async function resolveOwnerId(labels: unknown): Promise<string | null> {
  const account = extractAccount(labels);
  if (!account) return null;
  const user = await prisma.user.findUnique({
    where: { id: account },
    select: { id: true },
  });
  return user ? user.id : null;
}

function extractAccount(labels: unknown): string | null {
  let obj: unknown = labels;
  if (typeof labels === "string") {
    try {
      obj = JSON.parse(labels);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const v = (obj as Record<string, unknown>).account;
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}
