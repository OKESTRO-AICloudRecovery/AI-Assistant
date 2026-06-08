"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// 발견된 노드 미리보기 — discover API 응답과 동일한 모양
type DiscoveredHost = { name: string; hostname: string; ip: string | null; roles: string[] };
type DiscoveredDeployment = { name: string; namespace: string };
type DiscoverResult = { hosts: DiscoveredHost[]; deployments: DiscoveredDeployment[] };

type Step = "form" | "review" | "done";

type FormState = {
  apiUrl: string;
  token: string;
  ca: string;
  insecure: boolean;
  clusterName: string;
  group: string;
};

const EMPTY_FORM: FormState = {
  apiUrl: "",
  token: "",
  ca: "",
  insecure: false,
  clusterName: "",
  group: "",
};

type ImportResult = {
  createdCount: number;
  skippedCount: number;
  created: { kind: string; name: string }[];
  skipped: { kind: string; name: string; reason: string }[];
};

export default function ClusterImport() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("form");
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [discovered, setDiscovered] = useState<DiscoverResult | null>(null);
  // 사용자가 선택 해제 가능 — 기본은 전부 선택
  const [hostSel, setHostSel] = useState<Record<string, boolean>>({});
  const [depSel, setDepSel] = useState<Record<string, boolean>>({});
  const [includeCluster, setIncludeCluster] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  function reset() {
    setStep("form");
    setForm(EMPTY_FORM);
    setDiscovered(null);
    setHostSel({});
    setDepSel({});
    setIncludeCluster(true);
    setError(null);
    setResult(null);
  }

  async function onDiscover(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!form.apiUrl.trim() || !form.token.trim()) {
      setError("API URL 과 토큰은 필수입니다.");
      return;
    }
    const isHttps = form.apiUrl.trim().toLowerCase().startsWith("https://");
    if (isHttps && !form.ca.trim() && !form.insecure) {
      setError("CA 인증서를 넣거나 'TLS 검증 건너뛰기' 를 선택해야 합니다. (http:// 로 입력 시엔 CA 가 필요 없습니다)");
      return;
    }
    if (!form.clusterName.trim()) {
      setError("클러스터 이름은 필수입니다. 알람 라벨 cluster=... 와 동일하게 맞춰주세요.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/nodes/discover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiUrl: form.apiUrl.trim(),
          token: form.token.trim(),
          ca: form.ca.trim(),
          insecure: form.insecure,
        }),
      });
      if (!res.ok) {
        const j = await safeJson(res);
        setError(j?.detail ?? j?.error ?? `가져오기 실패 (${res.status})`);
        return;
      }
      const j = (await res.json()) as DiscoverResult;
      setDiscovered(j);
      const hSel: Record<string, boolean> = {};
      for (const h of j.hosts) hSel[h.name] = true;
      const dSel: Record<string, boolean> = {};
      for (const d of j.deployments) dSel[`${d.namespace}/${d.name}`] = true;
      setHostSel(hSel);
      setDepSel(dSel);
      setStep("review");
    } catch (err) {
      setError(err instanceof Error ? err.message : "가져오기 실패");
    } finally {
      setBusy(false);
    }
  }

  async function onImport() {
    if (!discovered) return;
    setError(null);
    setBusy(true);
    try {
      const hosts = discovered.hosts.filter((h) => hostSel[h.name]);
      const deployments = discovered.deployments.filter(
        (d) => depSel[`${d.namespace}/${d.name}`],
      );
      const res = await fetch("/api/nodes/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clusterName: form.clusterName.trim(),
          group: form.group.trim() || undefined,
          includeCluster,
          hosts,
          deployments,
        }),
      });
      if (!res.ok) {
        const j = await safeJson(res);
        setError(j?.error ?? `등록 실패 (${res.status})`);
        return;
      }
      const j = (await res.json()) as ImportResult;
      setResult(j);
      setStep("done");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "등록 실패");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="cluster-import cluster-import--collapsed">
        <div>
          <h2 className="cluster-import__title">클러스터 자동 가져오기</h2>
          <p className="cluster-import__sub">
            쿠버네티스 마스터의 API 서버에 한 번 접속해서 워커 노드와 Deployment 를 한꺼번에 노드로 등록합니다.
          </p>
        </div>
        <button type="button" className="btn btn--primary" onClick={() => setOpen(true)}>
          시작하기
        </button>
      </div>
    );
  }

  return (
    <div className="cluster-import">
      <div className="cluster-import__head">
        <div>
          <h2 className="cluster-import__title">클러스터 자동 가져오기</h2>
          <p className="cluster-import__sub">
            {step === "form" && "마스터 API 서버 접속 정보를 넣으면, 한 번 호출로 워커 노드/Deployment 목록을 가져옵니다."}
            {step === "review" && "가져온 항목을 확인하고 등록할 것만 선택하세요."}
            {step === "done" && "등록 결과입니다."}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => {
            reset();
            setOpen(false);
          }}
        >
          닫기
        </button>
      </div>

      {step === "form" && (
        <>
          <Guide />
          <form className="cluster-import__form" onSubmit={onDiscover}>
            <div className="cluster-import__form-grid">
              <Field label="API URL" hint="예: https://10.0.2.10:6443 — 마스터 노드의 LAN IP. kubeconfig 의 127.0.0.1 은 그대로 쓰면 안 됨. (사내 프록시 뒤라면 http:// 도 허용)" required>
                <input
                  type="text"
                  value={form.apiUrl}
                  onChange={(e) => setForm({ ...form, apiUrl: e.target.value })}
                  placeholder="https://10.0.2.10:6443"
                />
              </Field>
              <Field label="클러스터 이름" hint="알람의 cluster 라벨과 같은 문자열로. 이게 cluster 종류 노드의 이름이자 매칭 키." required>
                <input
                  type="text"
                  value={form.clusterName}
                  onChange={(e) => setForm({ ...form, clusterName: e.target.value })}
                  placeholder="company-k3s"
                />
              </Field>
              <Field label="그룹 (선택)" hint="홈 그리드에서 카드 묶음용. 비우면 (미분류).">
                <input
                  type="text"
                  value={form.group}
                  onChange={(e) => setForm({ ...form, group: e.target.value })}
                  placeholder="k8s, company..."
                />
              </Field>
              <Field
                label="Bearer 토큰"
                hint="아래 가이드의 SA 발급 명령 출력값을 그대로 붙여넣기."
                required
                full
              >
                <textarea
                  rows={3}
                  value={form.token}
                  onChange={(e) => setForm({ ...form, token: e.target.value })}
                  placeholder="eyJhbGciOi..."
                />
              </Field>
              <Field
                label="CA 인증서"
                hint="kubeconfig 의 certificate-authority-data 를 그대로 (base64) 붙여넣거나, decode 한 PEM 텍스트를 붙여넣어도 됩니다."
                full
              >
                <textarea
                  rows={4}
                  value={form.ca}
                  onChange={(e) => setForm({ ...form, ca: e.target.value })}
                  placeholder="LS0tLS1CRUdJTiBDRVJU... 또는 -----BEGIN CERTIFICATE-----..."
                  disabled={form.insecure}
                />
                <label className="cluster-import__check">
                  <input
                    type="checkbox"
                    checked={form.insecure}
                    onChange={(e) => setForm({ ...form, insecure: e.target.checked })}
                  />
                  TLS 인증서 검증 건너뛰기 (사내망/테스트 한정)
                </label>
              </Field>
            </div>
            {error && <div className="error">{error}</div>}
            <div className="cluster-import__actions">
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? "가져오는 중..." : "가져오기"}
              </button>
            </div>
          </form>
        </>
      )}

      {step === "review" && discovered && (
        <div className="cluster-import__review">
          <label className="cluster-import__check">
            <input
              type="checkbox"
              checked={includeCluster}
              onChange={(e) => setIncludeCluster(e.target.checked)}
            />
            클러스터 노드 1개도 함께 등록 (kind=cluster, name=&quot;{form.clusterName.trim()}&quot;)
          </label>

          <ReviewList
            title={`호스트 (${discovered.hosts.length})`}
            empty="가져온 워커 노드가 없습니다."
            items={discovered.hosts.map((h) => ({
              key: h.name,
              label: h.name,
              meta: [h.ip ?? "(IP 없음)", h.roles.join(", ")],
            }))}
            sel={hostSel}
            onChange={setHostSel}
          />

          <ReviewList
            title={`Deployment (${discovered.deployments.length})`}
            empty="가져온 Deployment 가 없습니다."
            items={discovered.deployments.map((d) => ({
              key: `${d.namespace}/${d.name}`,
              label: d.name,
              meta: [d.namespace],
            }))}
            sel={depSel}
            onChange={setDepSel}
          />

          {error && <div className="error">{error}</div>}
          <div className="cluster-import__actions">
            <button type="button" className="btn" onClick={() => setStep("form")} disabled={busy}>
              뒤로
            </button>
            <button type="button" className="btn btn--primary" onClick={onImport} disabled={busy}>
              {busy ? "등록 중..." : "선택 항목 가져오기"}
            </button>
          </div>
        </div>
      )}

      {step === "done" && result && (
        <div className="cluster-import__done">
          <div className="cluster-import__summary">
            <span>
              새로 등록 <strong>{result.createdCount}</strong>
            </span>
            <span className="cluster-import__summary-sep">·</span>
            <span>
              건너뜀(중복) <strong>{result.skippedCount}</strong>
            </span>
          </div>
          {result.created.length > 0 && (
            <details open>
              <summary>새로 등록된 노드</summary>
              <ul>
                {result.created.map((n, i) => (
                  <li key={i}>
                    <code>{n.kind}</code> {n.name}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {result.skipped.length > 0 && (
            <details>
              <summary>건너뛴 항목</summary>
              <ul>
                {result.skipped.map((n, i) => (
                  <li key={i}>
                    <code>{n.kind}</code> {n.name} — {n.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="cluster-import__actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                reset();
              }}
            >
              다시 가져오기
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                reset();
                setOpen(false);
              }}
            >
              완료
            </button>
          </div>
        </div>
      )}
    </div>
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
  hint?: string;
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

function ReviewList({
  title,
  empty,
  items,
  sel,
  onChange,
}: {
  title: string;
  empty: string;
  items: { key: string; label: string; meta: string[] }[];
  sel: Record<string, boolean>;
  onChange: (next: Record<string, boolean>) => void;
}) {
  const allOn = items.length > 0 && items.every((it) => sel[it.key]);
  return (
    <div className="cluster-import__review-block">
      <div className="cluster-import__review-head">
        <h3>{title}</h3>
        {items.length > 0 && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              const next = { ...sel };
              for (const it of items) next[it.key] = !allOn;
              onChange(next);
            }}
          >
            {allOn ? "전체 해제" : "전체 선택"}
          </button>
        )}
      </div>
      {items.length === 0 ? (
        <div className="cluster-import__review-empty">{empty}</div>
      ) : (
        <ul className="cluster-import__review-list">
          {items.map((it) => (
            <li key={it.key}>
              <label>
                <input
                  type="checkbox"
                  checked={!!sel[it.key]}
                  onChange={(e) => onChange({ ...sel, [it.key]: e.target.checked })}
                />
                <span className="cluster-import__review-name">{it.label}</span>
                {it.meta.map((m, i) => (
                  <span key={i} className="cluster-import__review-meta">{m}</span>
                ))}
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Guide() {
  return (
    <section className="cluster-import__guide" aria-label="설정 가이드">
      <header className="cluster-import__guide-head">
        <div>
          <h3 className="cluster-import__guide-title">설정 가이드</h3>
          <p className="cluster-import__guide-lede">
            아래 4단계를 따라 한 번만 발급해두면, 이후엔 폼 4칸 채우는 것으로 끝납니다.
          </p>
        </div>
        <div className="cluster-import__guide-pills">
          <span className="cluster-import__pill"><code>nodes</code></span>
          <span className="cluster-import__pill"><code>namespaces</code></span>
          <span className="cluster-import__pill"><code>deployments.apps</code></span>
          <span className="cluster-import__pill cluster-import__pill--muted">read-only</span>
        </div>
      </header>

      <ol className="cluster-import__steps">
        <Step n={1} title="API URL — 마스터 노드 LAN IP + 6443" tag="endpoint">
          <p>
            kubeconfig (<code>~/.kube/config</code> 또는 k3s 의 <code>/etc/rancher/k3s/k3s.yaml</code>) 의{" "}
            <code>clusters[].cluster.server</code> 값입니다. k3s 기본값은{" "}
            <code>https://127.0.0.1:6443</code> 이라 WMS 가 다른 호스트에서 돌면 닿지 않으니{" "}
            <strong>마스터의 실제 LAN IP</strong> 로 바꿔 넣으세요. 방화벽 6443 허용도 잊지 말 것.
          </p>
          <CodeBlock label="마스터에서 IP 확인" code={`ip -4 addr show | awk '/inet /{print $2}'`} />
        </Step>

        <Step n={2} title="Bearer 토큰 — WMS 전용 read-only SA 발급" tag="kubectl">
          <p>
            admin 권한 그대로는 과합니다. <code>nodes / namespaces / deployments</code> 만{" "}
            <strong>list</strong> 할 수 있는 ServiceAccount 를 만들고 토큰만 받아오세요.
            마스터에서 4줄 실행하면 끝.
          </p>
          <CodeBlock
            label="마스터에서 실행 (한 번만)"
            code={`kubectl -n kube-system create sa wms-reader

kubectl create clusterrole wms-reader \\
  --verb=get,list,watch \\
  --resource=nodes,namespaces,deployments.apps

kubectl create clusterrolebinding wms-reader \\
  --clusterrole=wms-reader \\
  --serviceaccount=kube-system:wms-reader

# 1년짜리 토큰 발급 (k8s/k3s 1.24+)
kubectl -n kube-system create token wms-reader --duration=8760h`}
          />
          <p className="cluster-import__step-note">
            마지막 명령의 출력 한 줄을 그대로 위 폼의 <strong>Bearer 토큰</strong> 칸에 붙여넣습니다.
          </p>
        </Step>

        <Step n={3} title="CA 인증서 — kubeconfig 에서 복사" tag="TLS">
          <p>
            kubeconfig 의 <code>clusters[].cluster.certificate-authority-data</code> 값을 그대로{" "}
            <strong>base64 인 채로</strong> 붙여넣으면 됩니다 — WMS 가 알아서 decode 합니다.{" "}
            <code>-----BEGIN CERTIFICATE-----</code> PEM 으로 decode 해 붙여도 OK.
          </p>
          <CodeBlock
            label="한 줄 추출 (base64 그대로)"
            code={`grep certificate-authority-data ~/.kube/config | awk '{print $2}'`}
          />
          <CodeBlock
            label="PEM 으로 보고 싶다면"
            code={`grep certificate-authority-data ~/.kube/config \\
  | awk '{print $2}' | base64 -d`}
          />
          <p className="cluster-import__step-note">
            사내망/테스트라 CA 가 번거롭다면 폼의 <em>&quot;TLS 인증서 검증 건너뛰기&quot;</em> 체크박스를 켜도 됩니다.
            대신 중간자 공격 위험이 있어 운영에선 권장하지 않습니다.
          </p>
        </Step>

        <Step n={4} title="클러스터 이름 — 알람 라벨과 동일하게" tag="matching">
          <p>
            WMS 는 알람의 <code>cluster=&quot;...&quot;</code> 라벨로 cluster 노드를 매칭합니다.
            위 폼의 <strong>클러스터 이름</strong> 칸은 실제 알람 페이로드의 값과{" "}
            <strong>문자열 정확 일치</strong> 여야 합니다. (kubeconfig 의{" "}
            <code>clusters[].name</code> 과 다를 수 있으니 실제 알람 한 건을 확인하세요.)
          </p>
        </Step>
      </ol>

      <div className="cluster-import__guide-warn" role="note">
        <span className="cluster-import__guide-warn-icon" aria-hidden>!</span>
        <div>
          <strong>보안 주의.</strong> 위 토큰은 노드/Deployment 를 조회할 수 있는 read 권한입니다.
          노출되면 즉시{" "}
          <code>kubectl -n kube-system delete sa wms-reader</code> 로 회수하고 위 절차를 다시 수행하세요.
        </div>
      </div>
    </section>
  );
}

function Step({
  n,
  title,
  tag,
  children,
}: {
  n: number;
  title: string;
  tag?: string;
  children: React.ReactNode;
}) {
  return (
    <li className="cluster-import__step">
      <div className="cluster-import__step-num" aria-hidden>{n}</div>
      <div className="cluster-import__step-body">
        <div className="cluster-import__step-head">
          <h4>{title}</h4>
          {tag && <span className="cluster-import__step-tag">{tag}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

function CodeBlock({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  async function onCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 클립보드 권한이 없는 환경 — 사용자가 직접 선택해 복사
    }
  }
  return (
    <div className="cluster-import__code">
      <div className="cluster-import__code-head">
        <span className="cluster-import__code-label">{label}</span>
        <button
          type="button"
          className="cluster-import__code-copy"
          onClick={onCopy}
          aria-label="명령 복사"
        >
          {copied ? "복사됨" : "복사"}
        </button>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

async function safeJson(res: Response): Promise<{ error?: string; detail?: string } | null> {
  try {
    return (await res.json()) as { error?: string; detail?: string };
  } catch {
    return null;
  }
}
