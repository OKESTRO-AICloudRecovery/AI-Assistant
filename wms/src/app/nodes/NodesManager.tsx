"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { NODE_KINDS, NODE_KIND_LABEL, UNSET_GROUP_LABEL, type NodeKind } from "@/lib/nodes";
import { usePasswordGate } from "../PasswordGate";
import { usePagination, PaginationControls } from "../Pagination";

type NodeItem = {
  id: number;
  kind: string;
  name: string;
  group: string | null;
  ip: string | null;
  hostname: string | null;
  cluster: string | null;
  namespace: string | null;
};

type FormState = {
  kind: NodeKind;
  name: string;
  group: string;
  ip: string;
  hostname: string;
  cluster: string;
  namespace: string;
};

const EMPTY_FORM: FormState = {
  kind: "host",
  name: "",
  group: "",
  ip: "",
  hostname: "",
  cluster: "",
  namespace: "",
};

// 필터 — 빈 문자열은 "전체". 등록된 노드의 unique 값에서 옵션을 동적으로 구한다.
type FilterState = {
  kind: "" | NodeKind;
  group: string;
  cluster: string;
  namespace: string;
  query: string; // name / ip / hostname 자유 검색 (대소문자 무시)
};

const EMPTY_FILTER: FilterState = {
  kind: "",
  group: "",
  cluster: "",
  namespace: "",
  query: "",
};

// 종류별 알람 매칭 가이드 — 폼에서 종류 선택 시 어떤 라벨과 매칭되는지 인라인으로 안내.
// 각 row 는 "내가 입력한 노드 필드 → 알람 어떤 라벨과 비교 / 어떻게 매칭" 형식.
type GuideRow = {
  input: string; // 노드 추가 폼의 입력 필드 (Hostname, IP 등)
  required: "필수" | "선택" | "표시용";
  labels: string[]; // 알람의 어떤 라벨과 비교되는지
  rule: string; // 매칭 규칙 한 줄 설명
};
type Guide = { title: string; subtitle: string; rows: GuideRow[]; example?: string };

const MATCH_GUIDE: Record<NodeKind, Guide> = {
  host: {
    title: "호스트 매칭",
    subtitle:
      "노드에 입력한 IP / Hostname 이, 알람 라벨에서 호스트로 추정되는 값과 같으면 매칭됩니다.",
    rows: [
      {
        input: "이름",
        required: "표시용",
        labels: [],
        rule: "매칭에는 사용하지 않음. 화면에 보이는 라벨일 뿐.",
      },
      {
        input: "그룹",
        required: "표시용",
        labels: [],
        rule: "홈/그리드에서 카드 묶음용. 매칭에는 안 씀.",
      },
      {
        input: "IP",
        required: "선택",
        labels: ["instance", "node", "targetHost", "internal_ip"],
        rule:
          "위 라벨 중 하나가 입력한 IP 와 정확히 같거나 'IP:포트' / 'IP/...' 형태로 시작/끝나면 매칭.",
      },
      {
        input: "Hostname",
        required: "선택",
        labels: ["instance", "node", "targetHost", "internal_ip"],
        rule:
          "위 라벨 중 하나가 hostname 과 같거나 'host:port' 형태면 매칭. 부분 포함도 인정 (IP 가 아닌 경우).",
      },
    ],
    example:
      'instance="k3s-worker-svc" / node="k3s-worker-svc" / targetHost="10.0.2.41"',
  },
  cluster: {
    title: "클러스터 매칭",
    subtitle:
      "노드의 Cluster 필드가 알람의 cluster 라벨과 정확히 일치할 때 매칭됩니다.",
    rows: [
      {
        input: "이름",
        required: "표시용",
        labels: [],
        rule: "보통 Cluster 값과 동일하게 적지만 매칭에는 사용 안 함.",
      },
      {
        input: "그룹",
        required: "표시용",
        labels: [],
        rule: "카드 묶음용.",
      },
      {
        input: "Cluster",
        required: "필수",
        labels: ["cluster"],
        rule: "알람의 cluster 라벨과 문자열 정확 일치.",
      },
    ],
    example: 'cluster="company-k3s"',
  },
  deployment: {
    title: "Deployment 매칭",
    subtitle:
      "노드의 \"이름\" 필드가 알람의 deployment 라벨(또는 alias deploymentname), 혹은 pod 라벨에서 자동 추론된 deployment 이름과 정확히 같을 때 매칭됩니다.",
    rows: [
      {
        input: "이름",
        required: "필수",
        labels: ["deployment", "deploymentname", "pod (앞부분 추론)"],
        rule:
          "노드 이름 ↔ deployment 라벨 (없으면 deploymentname 라벨) 과 문자열 정확 일치. 두 라벨 모두 없고 pod 라벨이 \"{이름}-{rs_hash 8~10자}-{pod_hash 5자}\" 형식이면 앞 \"{이름}\" 부분을 deployment 이름으로 추론해 매칭.",
      },
      {
        input: "그룹",
        required: "표시용",
        labels: [],
        rule: "카드 묶음용. 예: company-k3s/default.",
      },
      {
        input: "Cluster",
        required: "선택",
        labels: ["cluster"],
        rule:
          "비워두면 모든 클러스터의 동명 deployment 와 매칭. 입력 시 알람의 cluster 라벨과도 일치해야 함.",
      },
      {
        input: "Namespace",
        required: "선택",
        labels: ["namespace"],
        rule:
          "비워두면 모든 네임스페이스의 동명 deployment 와 매칭. 입력 시 알람의 namespace 라벨과도 일치해야 함.",
      },
    ],
    example:
      'deployment="fault-crashloop"  /  pod="fault-crashloop-65fdfd4c7f-stdz6" → fault-crashloop',
  },
  statefulset: {
    title: "StatefulSet 매칭",
    subtitle:
      "노드의 \"이름\" 필드가 알람의 statefulset 라벨, 혹은 pod 라벨에서 추론된 StatefulSet 이름과 정확히 같을 때 매칭됩니다.",
    rows: [
      {
        input: "이름",
        required: "필수",
        labels: ["statefulset", "pod (앞부분 추론)"],
        rule:
          "노드 이름 ↔ statefulset 라벨과 정확 일치. 라벨이 없고 pod 라벨이 \"{이름}-{순번}\" 형식(예: db-0)이면 앞 \"{이름}\" 부분을 추론해 매칭.",
      },
      {
        input: "그룹",
        required: "표시용",
        labels: [],
        rule: "카드 묶음용.",
      },
      {
        input: "Cluster",
        required: "선택",
        labels: ["cluster"],
        rule: "비워두면 모든 클러스터의 동명 StatefulSet 와 매칭. 입력 시 cluster 라벨과도 일치해야 함.",
      },
      {
        input: "Namespace",
        required: "선택",
        labels: ["namespace"],
        rule: "비워두면 모든 네임스페이스와 매칭. 입력 시 namespace 라벨과도 일치해야 함.",
      },
    ],
    example: 'statefulset="db"  /  pod="db-0" → db',
  },
  daemonset: {
    title: "DaemonSet 매칭",
    subtitle:
      "노드의 \"이름\" 필드가 알람의 daemonset 라벨, 혹은 pod 라벨에서 추론된 DaemonSet 이름과 정확히 같을 때 매칭됩니다.",
    rows: [
      {
        input: "이름",
        required: "필수",
        labels: ["daemonset", "pod (앞부분 추론)"],
        rule:
          "노드 이름 ↔ daemonset 라벨과 정확 일치. 라벨이 없고 pod 라벨이 \"{이름}-{해시 5자}\" 형식이면 앞 \"{이름}\" 부분을 추론해 매칭.",
      },
      {
        input: "그룹",
        required: "표시용",
        labels: [],
        rule: "카드 묶음용.",
      },
      {
        input: "Cluster",
        required: "선택",
        labels: ["cluster"],
        rule: "비워두면 모든 클러스터의 동명 DaemonSet 와 매칭. 입력 시 cluster 라벨과도 일치해야 함.",
      },
      {
        input: "Namespace",
        required: "선택",
        labels: ["namespace"],
        rule: "비워두면 모든 네임스페이스와 매칭. 입력 시 namespace 라벨과도 일치해야 함.",
      },
    ],
    example: 'daemonset="node-exporter"  /  pod="node-exporter-abc12" → node-exporter',
  },
};

export default function NodesManager({ initialNodes }: { initialNodes: NodeItem[] }) {
  const router = useRouter();
  const [nodes, setNodes] = useState<NodeItem[]>(initialNodes);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  // 삭제 직전 계정 비밀번호 확인 모달.
  const { requestPassword, element: passwordGate } = usePasswordGate();

  // 필터 옵션 — 현재 등록된 노드에서 unique 값 추출. kind 가 좁혀지면 group/cluster/namespace 도 그 안에서만.
  // 사용자가 kind 를 바꿔 옵션이 사라지더라도 선택값이 stale 일 수 있어 effective state 는
  // filterNodes 에서 다시 한 번 매칭으로 처리한다 (UI 는 그대로 두고 빈 결과만 보여줌).
  const options = useMemo(() => buildOptions(nodes, filter.kind), [nodes, filter.kind]);

  const filteredNodes = useMemo(() => filterNodes(nodes, filter), [nodes, filter]);
  const { pageItems, page, setPage, totalPages } = usePagination(filteredNodes, 20);
  const filterActive =
    filter.kind !== "" ||
    filter.group !== "" ||
    filter.cluster !== "" ||
    filter.namespace !== "" ||
    filter.query.trim() !== "";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!form.name.trim()) {
      setError("name 은 필수입니다.");
      return;
    }
    if (!form.group.trim()) {
      setError("그룹은 필수입니다. (그룹별 보기 카드로 묶입니다)");
      return;
    }
    const res = await fetch("/api/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    if (!res.ok) {
      const j = await safeJson(res);
      setError(j?.error ?? `등록 실패 (${res.status})`);
      return;
    }
    const { node } = (await res.json()) as { node: NodeItem };
    setNodes((prev) => [...prev, node].sort(sortNodes));
    setForm(EMPTY_FORM);
    startTransition(() => router.refresh());
  }

  async function handleDelete(id: number) {
    const password = await requestPassword("이 노드를 삭제할까요?");
    if (password == null) return; // 취소
    const res = await fetch(`/api/nodes/${id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      alert(res.status === 401 ? "비밀번호가 일치하지 않습니다." : `삭제 실패 (${res.status})`);
      return;
    }
    setNodes((prev) => prev.filter((n) => n.id !== id));
    startTransition(() => router.refresh());
  }

  // 그룹 inline 편집 — 빈 값 또는 공백은 null 로 저장해 "그룹 설정 안함" 으로 본다.
  async function handleGroupSave(id: number, next: string) {
    const trimmed = next.trim();
    const payload = trimmed.length > 0 ? trimmed : null;
    const res = await fetch(`/api/nodes/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: payload }),
    });
    if (!res.ok) {
      const j = await safeJson(res);
      alert(
        j?.error === "group_required_no_cluster"
          ? "이 노드는 클러스터에 속하지 않아 그룹을 비울 수 없습니다."
          : `그룹 변경 실패 (${res.status})`,
      );
      return false;
    }
    setNodes((prev) =>
      prev.map((n) => (n.id === id ? { ...n, group: payload } : n)),
    );
    startTransition(() => router.refresh());
    return true;
  }

  // 종류별로 표시할 필드 집합 — 무의미한 입력 칸을 숨겨 사용자가 헷갈리지 않도록.
  const shownFields = visibleFieldsFor(form.kind);
  // 종류별 매칭 가이드 — 폼 위 안내 박스에 노출.
  const guide = MATCH_GUIDE[form.kind];

  return (
    <section className="nodes-manager">
      {passwordGate}
      <form className="nodes-manager__form" onSubmit={handleSubmit}>
        <h2 className="nodes-manager__form-title">새 노드 추가</h2>

        <details className="nodes-manager__guide">
          <summary className="nodes-manager__guide-head">
            <span className="nodes-manager__guide-title">{guide.title}</span>
            <span className="nodes-manager__guide-sub">{guide.subtitle}</span>
          </summary>
          <table className="nodes-manager__guide-table">
            <thead>
              <tr>
                <th>노드 입력 필드</th>
                <th>알람 라벨</th>
                <th>매칭 규칙</th>
              </tr>
            </thead>
            <tbody>
              {guide.rows.map((row, i) => (
                <tr key={i}>
                  <td>
                    <span className="nodes-manager__guide-input">{row.input}</span>
                    <span
                      className={`nodes-manager__guide-req nodes-manager__guide-req--${row.required === "필수" ? "required" : row.required === "선택" ? "optional" : "display"}`}
                    >
                      {row.required}
                    </span>
                  </td>
                  <td>
                    {row.labels.length === 0 ? (
                      <span className="nodes-manager__guide-none">—</span>
                    ) : (
                      row.labels.map((l) => (
                        <code key={l} className="nodes-manager__guide-label">
                          {l}
                        </code>
                      ))
                    )}
                  </td>
                  <td className="nodes-manager__guide-rule">{row.rule}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {guide.example && (
            <div className="nodes-manager__guide-example">
              <span className="nodes-manager__guide-example-label">예시 알람 라벨</span>
              <code>{guide.example}</code>
            </div>
          )}
        </details>

        <div className="nodes-manager__form-grid">
          <Field label="종류">
            <select
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value as NodeKind })}
            >
              {NODE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {NODE_KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="이름 (표시명)" required>
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={placeholderName(form.kind)}
            />
          </Field>

          <Field label="그룹" required>
            <input
              type="text"
              value={form.group}
              onChange={(e) => setForm({ ...form, group: e.target.value })}
              placeholder="WMS-Prod, k8s/default ..."
            />
          </Field>

          {shownFields.ip && (
            <Field label="IP">
              <input
                type="text"
                value={form.ip}
                onChange={(e) => setForm({ ...form, ip: e.target.value })}
                placeholder="10.0.0.21"
              />
            </Field>
          )}
          {shownFields.hostname && (
            <Field label="Hostname">
              <input
                type="text"
                value={form.hostname}
                onChange={(e) => setForm({ ...form, hostname: e.target.value })}
                placeholder="web-01.prod"
              />
            </Field>
          )}
          {shownFields.cluster && (
            <Field label="Cluster">
              <input
                type="text"
                value={form.cluster}
                onChange={(e) => setForm({ ...form, cluster: e.target.value })}
                placeholder="k8s-prod"
              />
            </Field>
          )}
          {shownFields.namespace && (
            <Field label="Namespace">
              <input
                type="text"
                value={form.namespace}
                onChange={(e) => setForm({ ...form, namespace: e.target.value })}
                placeholder="default"
              />
            </Field>
          )}
        </div>
        {error && <div className="error">{error}</div>}
        <div className="nodes-manager__form-actions">
          <button type="submit" className="btn btn--primary" disabled={pending}>
            추가
          </button>
        </div>
      </form>

      <div className="nodes-manager__list-header">
        <h2 className="nodes-manager__list-title">
          등록된 노드
          {filterActive ? (
            <span className="nodes-manager__count">
              <strong>{filteredNodes.length}</strong>
              <span className="nodes-manager__count-sep"> / </span>
              <span>{nodes.length}</span>
            </span>
          ) : (
            <span className="nodes-manager__count">
              <strong>{nodes.length}</strong>
            </span>
          )}
        </h2>
        {filterActive && (
          <button
            type="button"
            className="btn nodes-manager__filter-reset"
            onClick={() => setFilter(EMPTY_FILTER)}
          >
            필터 초기화
          </button>
        )}
      </div>

      <div className="nodes-manager__filters" role="search">
        <label className="nodes-manager__filter">
          <span className="nodes-manager__filter-label">종류</span>
          <select
            value={filter.kind}
            onChange={(e) =>
              setFilter({ ...filter, kind: e.target.value as FilterState["kind"] })
            }
          >
            <option value="">전체</option>
            {NODE_KINDS.map((k) => (
              <option key={k} value={k}>
                {NODE_KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="nodes-manager__filter">
          <span className="nodes-manager__filter-label">그룹</span>
          <select
            value={filter.group}
            onChange={(e) => setFilter({ ...filter, group: e.target.value })}
          >
            <option value="">전체</option>
            <option value={UNSET_GROUP_VALUE}>{UNSET_GROUP_LABEL}</option>
            {options.groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>
        <label className="nodes-manager__filter">
          <span className="nodes-manager__filter-label">Cluster</span>
          <select
            value={filter.cluster}
            onChange={(e) => setFilter({ ...filter, cluster: e.target.value })}
            disabled={options.clusters.length === 0}
          >
            <option value="">전체</option>
            {options.clusters.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="nodes-manager__filter">
          <span className="nodes-manager__filter-label">Namespace</span>
          <select
            value={filter.namespace}
            onChange={(e) => setFilter({ ...filter, namespace: e.target.value })}
            disabled={options.namespaces.length === 0}
          >
            <option value="">전체</option>
            {options.namespaces.map((ns) => (
              <option key={ns} value={ns}>
                {ns}
              </option>
            ))}
          </select>
        </label>
        <label className="nodes-manager__filter nodes-manager__filter--query">
          <span className="nodes-manager__filter-label">검색</span>
          <input
            type="search"
            value={filter.query}
            onChange={(e) => setFilter({ ...filter, query: e.target.value })}
            placeholder="이름 / IP / hostname"
          />
        </label>
      </div>

      {nodes.length === 0 ? (
        <div className="box" style={{ textAlign: "center", color: "#64748b" }}>
          등록된 노드가 없습니다.
        </div>
      ) : filteredNodes.length === 0 ? (
        <div className="box" style={{ textAlign: "center", color: "#64748b" }}>
          필터 조건에 맞는 노드가 없습니다.
        </div>
      ) : (
        <table className="alert-table">
          <thead>
            <tr>
              <th>종류</th>
              <th>이름</th>
              <th>그룹</th>
              <th>IP</th>
              <th>Hostname</th>
              <th>Cluster</th>
              <th>Namespace</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {pageItems.map((n) => (
              <tr key={n.id}>
                <td>{NODE_KIND_LABEL[n.kind as NodeKind] ?? n.kind}</td>
                <td className="mono">{n.name}</td>
                <td>
                  <GroupCell
                    node={n}
                    onSave={(next) => handleGroupSave(n.id, next)}
                    disabled={pending}
                  />
                </td>
                <td className="mono">{n.ip ?? "-"}</td>
                <td className="mono">{n.hostname ?? "-"}</td>
                <td className="mono">{n.cluster ?? "-"}</td>
                <td className="mono">{n.namespace ?? "-"}</td>
                <td>
                  <button
                    type="button"
                    className="btn btn--danger"
                    onClick={() => handleDelete(n.id)}
                    disabled={pending}
                  >
                    삭제
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <PaginationControls page={page} totalPages={totalPages} onChange={setPage} />
    </section>
  );
}

function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="nodes-manager__field">
      <span className="nodes-manager__field-label">
        {label}
        {required && <span className="required-mark"> *</span>}
      </span>
      {children}
    </label>
  );
}

// 그룹 셀 — 평소엔 라벨 + "수정" 아이콘 버튼, 클릭 시 인라인 input + 저장/취소.
// 그룹이 비어 있으면 옅은 톤의 "(그룹 설정 안함)" 으로 보여주고, 편집 시엔 비어있는 텍스트로 시작.
function GroupCell({
  node,
  onSave,
  disabled,
}: {
  node: NodeItem;
  onSave: (next: string) => Promise<boolean>;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(node.group ?? "");
  const [saving, setSaving] = useState(false);

  function startEdit() {
    setValue(node.group ?? "");
    setEditing(true);
  }
  async function commit() {
    if ((node.group ?? "") === value.trim()) {
      setEditing(false);
      return;
    }
    // cluster 가 없는 노드는 그룹이 유일한 분류 키 → 비우면 어느 보기에도 안 보이므로 막는다.
    if (value.trim().length === 0 && !node.cluster) {
      alert("이 노드는 클러스터에 속하지 않아 그룹을 비울 수 없습니다. 그룹을 입력하세요.");
      return;
    }
    setSaving(true);
    const ok = await onSave(value);
    setSaving(false);
    if (ok) setEditing(false);
  }
  function cancel() {
    setEditing(false);
    setValue(node.group ?? "");
  }

  if (editing) {
    return (
      <span className="group-cell group-cell--editing">
        <input
          type="text"
          value={value}
          autoFocus
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            else if (e.key === "Escape") cancel();
          }}
          placeholder={UNSET_GROUP_LABEL}
          className="group-cell__input"
        />
        <button
          type="button"
          className="group-cell__btn group-cell__btn--save"
          onClick={commit}
          disabled={saving || disabled}
          title="저장 (Enter)"
        >
          저장
        </button>
        <button
          type="button"
          className="group-cell__btn"
          onClick={cancel}
          disabled={saving}
          title="취소 (Esc)"
        >
          취소
        </button>
      </span>
    );
  }
  const hasGroup = !!node.group;
  return (
    <span className="group-cell">
      <span className={`group-cell__value${hasGroup ? "" : " group-cell__value--unset"}`}>
        {hasGroup ? node.group : UNSET_GROUP_LABEL}
      </span>
      <button
        type="button"
        className="group-cell__edit"
        onClick={startEdit}
        disabled={disabled}
        aria-label="그룹 수정"
        title="그룹 수정"
      >
        ✎
      </button>
    </span>
  );
}

function visibleFieldsFor(kind: NodeKind): Record<
  "ip" | "hostname" | "cluster" | "namespace",
  boolean
> {
  switch (kind) {
    case "host":
      return { ip: true, hostname: true, cluster: false, namespace: false };
    case "cluster":
      return { ip: false, hostname: false, cluster: true, namespace: false };
    // 워크로드(Deployment/StatefulSet/DaemonSet)는 모두 cluster/namespace 로 매칭.
    case "deployment":
    case "statefulset":
    case "daemonset":
      return { ip: false, hostname: false, cluster: true, namespace: true };
  }
}

function placeholderName(kind: NodeKind): string {
  switch (kind) {
    case "host":
      return "web-01.prod";
    case "cluster":
      return "k8s-prod (cluster 값과 동일하게)";
    case "deployment":
      return "orders (deployment 라벨 값)";
    case "statefulset":
      return "db (statefulset 라벨 값)";
    case "daemonset":
      return "node-exporter (daemonset 라벨 값)";
  }
}

function sortNodes(a: NodeItem, b: NodeItem): number {
  if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
  return a.name.localeCompare(b.name);
}

async function safeJson(res: Response): Promise<{ error?: string } | null> {
  try {
    return (await res.json()) as { error?: string };
  } catch {
    return null;
  }
}

// 필터 셀렉트의 옵션 목록 — kind 가 지정되면 그 kind 안에서만 unique 추출.
function buildOptions(
  nodes: NodeItem[],
  kind: "" | NodeKind,
): { groups: string[]; clusters: string[]; namespaces: string[] } {
  const scoped = kind ? nodes.filter((n) => n.kind === kind) : nodes;
  return {
    groups: uniqueSorted(scoped.map((n) => n.group)),
    clusters: uniqueSorted(scoped.map((n) => n.cluster)),
    namespaces: uniqueSorted(scoped.map((n) => n.namespace)),
  };
}

function uniqueSorted(values: (string | null)[]): string[] {
  const set = new Set<string>();
  for (const v of values) {
    if (v && v.length > 0) set.add(v);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

// 그룹 셀렉트에서 "(그룹 설정 안함)" 을 선택하면 group === null 인 노드만 매칭한다.
// 빈 문자열은 "전체" 의 의미라 충돌하므로 명시적인 sentinel 을 따로 둔다.
const UNSET_GROUP_VALUE = "__unset__";

function filterNodes(nodes: NodeItem[], f: FilterState): NodeItem[] {
  const q = f.query.trim().toLowerCase();
  return nodes.filter((n) => {
    if (f.kind && n.kind !== f.kind) return false;
    if (f.group) {
      if (f.group === UNSET_GROUP_VALUE) {
        if (n.group) return false;
      } else if (n.group !== f.group) {
        return false;
      }
    }
    if (f.cluster && n.cluster !== f.cluster) return false;
    if (f.namespace && n.namespace !== f.namespace) return false;
    if (q) {
      const haystack = [n.name, n.ip, n.hostname]
        .filter((s): s is string => !!s)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}
