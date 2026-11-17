"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ConnInfo } from "@/lib/clusterConn";

// 관측 대상(cluster 노드)의 접속정보를 등록/편집하는 모달.
// - create: K8s discover 없이 대상명 + (선택)K8s/Prometheus/Loki 를 직접 등록 (docker compose 인프라 등)
// - edit  : 기존 대상의 conn 편집. 시크릿(토큰/비밀번호)은 비워두면 기존 값 유지.

type Mode = "create" | "edit";

type Props = {
  mode: Mode;
  clusterId?: number; // edit 일 때 필수
  name?: string; // edit 일 때 표시(읽기 전용)
  initial?: ConnInfo; // edit 프리필 (시크릿 제외)
  onClose: () => void;
};

type BackendState = {
  k8sOn: boolean;
  apiUrl: string;
  token: string;
  actionToken: string;
  ca: string;
  insecure: boolean;
  promOn: boolean;
  promUrl: string;
  promUser: string;
  promPass: string;
  lokiOn: boolean;
  lokiUrl: string;
  lokiOrgId: string;
  lokiUser: string;
  lokiPass: string;
};

function initState(info?: ConnInfo): BackendState {
  return {
    k8sOn: !!info?.k8s,
    apiUrl: info?.k8s?.apiUrl ?? "",
    token: "",
    actionToken: "",
    ca: "",
    insecure: info?.k8s?.insecure ?? false,
    promOn: !!info?.prometheus,
    promUrl: info?.prometheus?.url ?? "",
    promUser: info?.prometheus?.username ?? "",
    promPass: "",
    lokiOn: !!info?.loki,
    lokiUrl: info?.loki?.url ?? "",
    lokiOrgId: info?.loki?.orgId ?? "",
    lokiUser: info?.loki?.username ?? "",
    lokiPass: "",
  };
}

export default function ClusterConnForm({ mode, clusterId, name, initial, onClose }: Props) {
  const router = useRouter();
  const [targetName, setTargetName] = useState(name ?? "");
  const [group, setGroup] = useState("");
  const [s, setS] = useState<BackendState>(initState(initial));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (patch: Partial<BackendState>) => setS((prev) => ({ ...prev, ...patch }));

  // K8s 조회 토큰 필수 여부: 신규 등록이거나, 편집이라도 저장된 토큰이 없으면 필수.
  // (편집 + 기존 토큰 보유 시에만 선택 — 비워두면 기존 토큰 유지)
  const tokenRequired = !(mode === "edit" && !!initial?.k8s?.hasToken);
  // 조치 토큰은 항상 선택. 편집 + 기존 조치 토큰 보유 시 비워두면 유지.
  const hasActionToken = mode === "edit" && !!initial?.k8s?.hasActionToken;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (mode === "create") {
      if (!targetName.trim()) return setError("대상 이름은 필수입니다. (알람의 cluster 라벨과 동일하게)");
      if (!group.trim()) return setError("그룹은 필수입니다.");
    }
    if (!s.k8sOn && !s.promOn && !s.lokiOn) {
      return setError("Kubernetes / Prometheus / Loki 중 최소 하나는 사용으로 켜고 입력하세요.");
    }
    // backend 내부 필수값 검증
    if (s.k8sOn) {
      if (!s.apiUrl.trim()) return setError("Kubernetes: API URL 은 필수입니다.");
      // 토큰은 신규 등록이거나, 편집이라도 저장된 토큰이 없으면 필수. (편집+기존토큰 있으면 비워두면 유지)
      if (tokenRequired && !s.token.trim())
        return setError("Kubernetes: 조회 토큰은 필수입니다. (저장된 토큰이 없으므로 입력하세요)");
    }
    if (s.promOn && !s.promUrl.trim()) return setError("Prometheus: URL 은 필수입니다.");
    if (s.lokiOn && !s.lokiUrl.trim()) return setError("Loki: URL 은 필수입니다.");

    // 페이로드 조립.
    //   create: 끈 backend 는 아예 보내지 않음.
    //   edit  : 끈 backend 는 null 로 보내 제거.
    const off = mode === "edit" ? null : undefined;
    const payload: Record<string, unknown> = {
      k8s: s.k8sOn
        ? { apiUrl: s.apiUrl, token: s.token, actionToken: s.actionToken, ca: s.ca, insecure: s.insecure }
        : off,
      prometheus: s.promOn
        ? { url: s.promUrl, username: s.promUser, password: s.promPass }
        : off,
      loki: s.lokiOn
        ? { url: s.lokiUrl, orgId: s.lokiOrgId, username: s.lokiUser, password: s.lokiPass }
        : off,
    };

    setBusy(true);
    try {
      const url = mode === "create" ? "/api/clusters" : `/api/clusters/${clusterId}/conn`;
      const method = mode === "create" ? "POST" : "PUT";
      if (mode === "create") {
        payload.name = targetName.trim();
        payload.group = group.trim();
      }
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        setError(j?.error ?? `저장 실패 (${res.status})`);
        return;
      }
      router.refresh();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "저장 실패");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cluster-conn__backdrop" role="dialog" aria-modal="true">
      <div className="cluster-conn__modal">
        <div className="cluster-import__head">
          <div>
            <h2 className="cluster-import__title">
              {mode === "create" ? "관측 대상 직접 등록" : `접속정보 편집 — ${name}`}
            </h2>
            <p className="cluster-import__sub">
              K8s 클러스터가 아닌 인프라(docker compose 등)도 Prometheus/Loki 만 등록할 수 있습니다.
              세 backend 모두 선택이며 사용할 것만 켜세요. 켠 backend 안에서도 <strong>URL 만 필수</strong>이고
              인증(사용자/비밀번호·Loki Org ID)은 해당 backend 에 인증/멀티테넌트가 설정돼 있을 때만 채우면 됩니다.
              K8s 를 끄면 이 대상에 K8s 조회 tool(pod/노드 등) 호출 시 MCP 가
              “K8s 미등록”으로 응답하고, Prometheus/Loki 조회는 정상 동작합니다.
              <br />
              <br />
              <strong>URL 입력 방식</strong> — URL 은 <strong>MCP 서버가 접속할 base 주소</strong>(<code>scheme://host:port</code>)만 넣고,
              <code>/api/v1/...</code> 같은 API 경로는 붙이지 마세요(클라이언트가 자동으로 붙입니다).
              Prometheus/Loki 를 K8s 클러스터로 띄웠다면 <strong>MCP 서버가 그 주소에 닿을 수 있어야</strong> 합니다:
              MCP 가 같은 클러스터 <strong>안</strong>(파드)에서 돌면 Service DNS
              (예: <code>http://prometheus.monitoring.svc:9090</code>), 클러스터 <strong>밖</strong>(별도 호스트)에서 돌면
              내부 <code>.svc</code> 주소는 풀리지 않으므로 NodePort/LoadBalancer/Ingress 등 외부에서 닿는 주소를 넣습니다.
              (기본 포트 — Prometheus <code>9090</code>, Loki <code>3100</code>)
              <span className="cluster-import__legend">
                <span className="required-mark">*</span> 표시는 (그 backend 를 켰을 때) 필수 항목입니다. 표시가 없으면 비워둬도 됩니다.
              </span>
            </p>
          </div>
          <button type="button" className="btn" onClick={onClose}>닫기</button>
        </div>

        <form className="cluster-import__form" onSubmit={onSubmit}>
          {mode === "create" && (
            <div className="cluster-import__form-grid">
              <Field label="대상 이름" hint="알람의 cluster 라벨과 동일. MCP 가 cluster 인자로 이 값을 찾습니다." required>
                <input value={targetName} onChange={(e) => setTargetName(e.target.value)} placeholder="company-compose-1" />
              </Field>
              <Field label="그룹" hint="홈 그리드 묶음용. 여러 관측 대상을 같은 그룹으로 묶을 수 있습니다." required>
                <input value={group} onChange={(e) => setGroup(e.target.value)} placeholder="company-a" />
              </Field>
            </div>
          )}

          {/* ── Kubernetes ── */}
          <Section
            title="Kubernetes"
            on={s.k8sOn}
            onToggle={(v) => set({ k8sOn: v })}
            note="클러스터가 아니면 끄세요. 끄면 이 대상에 k8s tool 호출 시 'K8s 미등록' 으로 응답합니다."
          >
            <div className="cluster-import__form-grid">
              <Field label="API URL" hint="마스터 API 서버 (MCP 에서 도달 가능한 IP). 예: https://10.0.2.10:6443" required>
                <input value={s.apiUrl} onChange={(e) => set({ apiUrl: e.target.value })} placeholder="https://10.0.2.10:6443" disabled={!s.k8sOn} />
              </Field>
              <Field
                label="조회 토큰"
                hint={mode === "edit" && initial?.k8s?.hasToken ? "비워두면 기존 토큰 유지. 교체하려면 새 토큰 입력." : "읽기 전용 SA 토큰 (MCP 조회·자동 불러오기용)."}
                required={tokenRequired}
              >
                <input type="password" value={s.token} onChange={(e) => set({ token: e.target.value })} placeholder={mode === "edit" && initial?.k8s?.hasToken ? "(기존 유지)" : "eyJhbGciOi..."} disabled={!s.k8sOn} autoComplete="new-password" />
              </Field>
              <Field
                label="조치용 토큰"
                hint={
                  hasActionToken ? (
                    "비워두면 기존 토큰 유지. 교체하려면 새 토큰 입력."
                  ) : (
                    <>
                      SAM 이 승인된 해결책을 실행할 때 쓰는 <code>sam-actor</code> SA 토큰. 조회 토큰과 별개이며 선택입니다.
                    </>
                  )
                }
              >
                <input type="password" value={s.actionToken} onChange={(e) => set({ actionToken: e.target.value })} placeholder={hasActionToken ? "(기존 유지)" : "(선택) eyJhbGciOi..."} disabled={!s.k8sOn} autoComplete="new-password" />
              </Field>
              <Field label="CA 인증서" hint="PEM 또는 base64. 비우고 아래 'TLS 검증 건너뛰기' 를 켜도 됩니다." full>
                <textarea rows={3} value={s.ca} onChange={(e) => set({ ca: e.target.value })} disabled={!s.k8sOn || s.insecure} placeholder="LS0tLS1CRUdJTi... 또는 -----BEGIN CERTIFICATE-----" />
                <label className="cluster-import__check">
                  <input type="checkbox" checked={s.insecure} onChange={(e) => set({ insecure: e.target.checked })} disabled={!s.k8sOn} />
                  TLS 인증서 검증 건너뛰기 (사내망/테스트 한정)
                </label>
              </Field>
            </div>
          </Section>

          {/* ── Prometheus ── */}
          <Section title="Prometheus" on={s.promOn} onToggle={(v) => set({ promOn: v })} note="이 대상에 Prometheus 가 있으면 켜세요. URL 만 필수이고, 사용자/비밀번호는 앞단에 Basic Auth 가 있을 때만 입력합니다(없으면 둘 다 비움).">
            <div className="cluster-import__form-grid">
              <Field
                label="URL"
                hint={
                  <>
                    MCP 서버가 접속할 base 주소(<code>scheme://host:port</code>, API 경로 제외). 기본 포트 <code>9090</code>.
                    <br />
                    클러스터 안: <code>http://prometheus.&lt;ns&gt;.svc:9090</code> · 밖: NodePort/LB/Ingress 등 외부 주소.
                  </>
                }
                required
              >
                <input value={s.promUrl} onChange={(e) => set({ promUrl: e.target.value })} placeholder="http://10.0.2.10:9090" disabled={!s.promOn} />
              </Field>
              <Field label="사용자" hint="앞단에 Basic Auth(리버스 프록시 등)가 있을 때만. 없으면 비움.">
                <input value={s.promUser} onChange={(e) => set({ promUser: e.target.value })} disabled={!s.promOn} autoComplete="off" placeholder="(Basic Auth 없으면 비움)" />
              </Field>
              <Field label="비밀번호" hint={mode === "edit" && initial?.prometheus?.hasPassword ? "비워두면 기존 유지." : "Basic Auth 비밀번호. 없으면 비움."}>
                <input type="password" value={s.promPass} onChange={(e) => set({ promPass: e.target.value })} disabled={!s.promOn} autoComplete="new-password" placeholder={mode === "edit" && initial?.prometheus?.hasPassword ? "(기존 유지)" : "(Basic Auth 없으면 비움)"} />
              </Field>
            </div>
          </Section>

          {/* ── Loki ── */}
          <Section title="Loki" on={s.lokiOn} onToggle={(v) => set({ lokiOn: v })} note="이 대상에 Loki 가 있으면 켜세요. URL 만 필수이고, Org ID·사용자·비밀번호는 멀티테넌트/Basic Auth 환경일 때만 입력합니다.">
            <div className="cluster-import__form-grid">
              <Field
                label="URL"
                hint={
                  <>
                    MCP 서버가 접속할 base 주소(<code>scheme://host:port</code>, API 경로 제외). 기본 포트 <code>3100</code>.
                    <br />
                    클러스터 안: <code>http://loki.&lt;ns&gt;.svc:3100</code> · 밖: NodePort/LB/Ingress 등 외부 주소.
                  </>
                }
                required
              >
                <input value={s.lokiUrl} onChange={(e) => set({ lokiUrl: e.target.value })} placeholder="http://10.0.2.10:3100" disabled={!s.lokiOn} />
              </Field>
              <Field
                label="Org ID"
                hint={
                  <>
                    Loki 자체의 멀티테넌트 헤더 <code>X-Scope-OrgID</code> (WMS 의 <code>account</code> 와는 다른 값).
                    Loki 가 <code>auth_enabled: true</code> 일 때만 필수이며, 로그를 적재할 때 쓴 <code>tenant_id</code> 와 같은 값을 넣으세요.
                    단일 테넌트(<code>auth_enabled: false</code>)면 비웁니다(Loki 가 내부적으로 <code>fake</code> 사용).
                  </>
                }
              >
                <input value={s.lokiOrgId} onChange={(e) => set({ lokiOrgId: e.target.value })} disabled={!s.lokiOn} autoComplete="off" placeholder="(단일 테넌트면 비움)" />
              </Field>
              <Field label="사용자" hint="Basic Auth 사용자. 없으면 비움.">
                <input value={s.lokiUser} onChange={(e) => set({ lokiUser: e.target.value })} disabled={!s.lokiOn} autoComplete="off" placeholder="(Basic Auth 없으면 비움)" />
              </Field>
              <Field label="비밀번호" hint={mode === "edit" && initial?.loki?.hasPassword ? "비워두면 기존 유지." : "Basic Auth 비밀번호. 없으면 비움."}>
                <input type="password" value={s.lokiPass} onChange={(e) => set({ lokiPass: e.target.value })} disabled={!s.lokiOn} autoComplete="new-password" placeholder={mode === "edit" && initial?.loki?.hasPassword ? "(기존 유지)" : "(Basic Auth 없으면 비움)"} />
              </Field>
            </div>
          </Section>

          {error && <div className="error">{error}</div>}
          <div className="cluster-import__actions">
            <button type="button" className="btn" onClick={onClose} disabled={busy}>취소</button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? "저장 중..." : "저장"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Section({
  title,
  on,
  onToggle,
  note,
  children,
}: {
  title: string;
  on: boolean;
  onToggle: (v: boolean) => void;
  note: string;
  children: React.ReactNode;
}) {
  return (
    <fieldset className="cluster-conn__section">
      <legend>
        <label className="cluster-import__check">
          <input type="checkbox" checked={on} onChange={(e) => onToggle(e.target.checked)} />
          <strong>{title}</strong> 사용
        </label>
      </legend>
      <p className="cluster-import__field-hint">{note}</p>
      {on && children}
    </fieldset>
  );
}

function Field({
  label,
  hint,
  required,
  full,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  required?: boolean;
  full?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className={`cluster-import__field${full ? " cluster-import__field--full" : ""}`}>
      <span className="cluster-import__field-label">
        {label}
        {required && <span className="required-mark"> *</span>}
      </span>
      {children}
      {hint && <span className="cluster-import__field-hint">{hint}</span>}
    </label>
  );
}
