/**
 * n8n 등이 아이템을 배열로 감싸 보내는 경우를 흡수한다.
 *
 * - 배열이면 첫 요소를 사용한다. (n8n HTTP 노드가 [{...}] 형태로 보내는 경우)
 * - 단일 객체면 그대로 반환한다.
 * - 빈 배열이면 undefined → 이후 스키마 검증에서 400으로 처리된다.
 */
export function unwrapSingle(body: unknown): unknown {
  return Array.isArray(body) ? body[0] : body;
}
