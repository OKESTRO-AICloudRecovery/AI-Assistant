import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/session";
import CopyField from "./CopyField";

export const dynamic = "force-dynamic";

// 사용자가 자기 Prometheus(메트릭/알람)·Loki(로그, Promtail)에 무엇을 넣어야 하는지 안내하는 페이지.
// 핵심: 로그인한 계정의 userId(ULID)를 account 라벨 값으로 그대로 복사하게 한다.
export default async function GuidePage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const account = session.userId; // ULID — 라벨 account 값

  const promYaml = `global:
  external_labels:
    cluster: <환경 이름>        # 이 환경을 가리키는 이름 (아래 2번 참고)
    account: ${account}   # 내 account 값 (위 1번에서 복사)`;

  const promtailYaml = `clients:
  - url: http://<loki-host>:3100/loki/api/v1/push
    external_labels:
      cluster: <환경 이름>      # Prometheus 와 똑같은 값
      account: ${account} # Prometheus 와 똑같은 값`;

  return (
    <div className="wms-page wms-page--wide">
      <h1>연동 가이드 — 라벨 설정</h1>
      <p className="nodes-manager__hint">
        WMS 는 들어오는 알람을 <strong>계정(사용자)별로 격리</strong>합니다. 알람·로그에 어느 계정·환경
        것인지가 실려 있어야 하므로, 각 환경의 <strong>Prometheus(메트릭/알람)</strong> 와{" "}
        <strong>Loki(로그)</strong> 에 <code>cluster</code>·<code>account</code> 라벨을 한 번만 설정하면
        됩니다. 그 뒤로는 모든 알람·로그에 자동으로 붙어 들어옵니다.
      </p>

      {/* 1. 내 account 값 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">1. 내 account 값</h2>
        <p className="cluster-import__sub">
          아래 값이 이 계정의 식별자입니다. 라벨 <code>account</code> 에 이 값을{" "}
          <strong>그대로</strong> 넣으세요. (로그인 아이디가 아니라 이 불투명한 ID 입니다.)
        </p>
        <CopyField value={account} />
      </section>

      {/* 2. 두 라벨 값의 출처 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">2. cluster·account 값은 어디서 오나</h2>
        <ul className="guide__list">
          <li>
            <code>cluster</code> — 이 환경(클러스터/​docker compose 등)을 가리키는 이름입니다. 보통{" "}
            <strong>Prometheus·Loki 를 구성할 때 먼저 정하고</strong>, 그 다음 WMS{" "}
            <Link href="/nodes">노드 관리</Link>에 <strong>같은 이름</strong>으로 관측 대상을 등록합니다.
            순서는 모니터링이 먼저고 WMS 가 그 이름을 따라가는 것이며, <strong>둘이 일치하기만</strong>{" "}
            하면 됩니다. (MCP 가 이 이름으로 접속정보를 찾습니다.)
          </li>
          <li>
            <code>account</code> — 이 사용자의 WMS 계정 ID(ULID)입니다. 위 <strong>1번</strong> 값을
            복사해 넣으세요. (이 값은 WMS 에서만 나오므로 WMS 계정이 먼저 필요합니다.)
          </li>
        </ul>
      </section>

      {/* 3. Prometheus */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">3. Prometheus (메트릭·알람)</h2>
        <p className="cluster-import__sub">
          <code>prometheus.yml</code> 의 <code>global.external_labels</code> 에 두 라벨을 추가하고
          Prometheus 를 reload 하세요. 여기서 <code>account</code> 가 알람의 소유 계정을 결정합니다.
        </p>
        <pre>{promYaml}</pre>
        <p className="cluster-import__field-hint">
          한 사용자가 여러 환경을 쓰면 환경마다 <code>cluster</code> 만 다르게 두고{" "}
          <code>account</code> 는 모두 위 값으로 동일하게 둡니다.
        </p>
      </section>

      {/* 4. Loki / Promtail */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">4. Loki (로그) — Promtail</h2>
        <p className="cluster-import__sub">
          Loki 는 Prometheus 같은 <code>global.external_labels</code> 가 없습니다. 로그 스트림의 라벨은
          <strong> Promtail</strong>(또는 Grafana Alloy)이 붙이므로, Promtail 설정의{" "}
          <code>clients</code> 아래 <code>external_labels</code> 에 같은 값을 넣습니다.
        </p>
        <pre>{promtailYaml}</pre>
        <p className="cluster-import__field-hint">
          Prometheus 와 <strong>똑같이 둘 다</strong> 넣으세요. Loki ruler 로 로그 기반 알람을 보내면
          그 알람의 라벨이 <strong>로그 스트림에서</strong> 오므로, <code>account</code> 가 없으면 그
          알람이 어느 계정인지 구분되지 않고 n8n·MCP 의 <code>(account, cluster)</code> 라우팅도
          어긋납니다. <code>cluster</code> 는 에이전트가 로그를 환경별로 좁혀 조회하는 데도 쓰입니다.
        </p>
      </section>

      {/* 5. 동작 흐름 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">5. 이렇게 동작합니다</h2>
        <ol className="guide__list">
          <li>
            Prometheus/Alertmanager(알람)와 Promtail→Loki(로그)에 <code>cluster</code>·
            <code>account</code> 라벨이 자동으로 실립니다.
          </li>
          <li>
            n8n 은 그 값을 <em>발명하지 않고</em> 그대로 중계합니다 — WMS 인입에 포함하고, MCP 도구
            호출 시 <code>account</code> 인자로 전달합니다.
          </li>
          <li>
            WMS 는 알람의 <code>account</code> 로 소유 계정을 정해 <strong>이 계정 화면에만</strong>{" "}
            표시합니다. <code>cluster</code> 이름이 다른 사용자와 겹쳐도 섞이지 않습니다.
          </li>
          <li>
            MCP 는 <code>(account, cluster)</code> 로 그 환경의 Prometheus/Loki/K8s 접속정보를 골라
            해당 backend 에 직접 질의합니다.
          </li>
        </ol>
      </section>

      {/* 6. 주의 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">6. 알아둘 점</h2>
        <ul className="guide__list">
          <li>
            <code>account</code> 라벨이 <strong>없는</strong> 알람도 깨지지 않습니다 — 기존처럼 노드
            매칭(cluster/instance)으로만 표시되며, MCP 는 같은 cluster 이름이 여러 계정에 겹칠 때만
            “account 를 지정하라”는 모호 오류를 냅니다.
          </li>
          <li>
            이 방식은 <strong>신뢰하는 라벨</strong>입니다. 환경 설정은 온보딩 때 통제하므로 보통
            안전하지만, 더 강한 격리가 필요하면 사용자별 인입 토큰으로 업그레이드할 수 있습니다.
          </li>
        </ul>
      </section>
    </div>
  );
}
