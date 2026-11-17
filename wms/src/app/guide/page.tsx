import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/session";
import CopyField from "./CopyField";

export const dynamic = "force-dynamic";

// 사용자가 자기 모니터링 스택(Prometheus·Loki·Alertmanager)을 WMS 에 붙이는 방법을 안내하는 페이지.
// 순서: (1) 식별 라벨(cluster/account) → (2) 알람 룰 → (3) Alertmanager 수신기(n8n webhook).
// 핵심: 로그인한 계정의 userId(ULID)를 account 라벨 값으로 그대로 복사하게 한다.
export default async function GuidePage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const account = session.userId; // ULID — 라벨 account 값

  const promYaml = `global:
  external_labels:
    cluster: <환경 이름>        # 이 환경을 가리키는 이름 (아래 2번 참고)
    account: ${account}   # 내 account 값 (위 1번에서 복사)`;

  // Prometheus 알람 룰 예시 — labels.severity / annotations.summary·description 가 핵심.
  const promRuleYaml = `groups:
  - name: node-basic
    rules:
      - alert: NodeFilesystemAlmostOutOfSpace
        expr: (node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"}) * 100 < 10
        for: 5m
        labels:
          severity: critical        # plan 심각도 판단에 반영
        annotations:
          summary: "루트 파일시스템 여유 공간 부족"          # 사람이 읽는 요약
          description: "{{ $labels.instance }} 루트 여유 공간이 임계치 아래입니다."`;

  const promtailYaml = `clients:
  - url: http://<loki-host>:3100/loki/api/v1/push
    external_labels:
      cluster: <환경 이름>      # Prometheus 와 똑같은 값
      account: ${account} # Prometheus 와 똑같은 값`;

  // Loki ruler(LogQL) 로그 기반 알람 예시 — 같은 Alertmanager 로 보낸다.
  const lokiRuleYaml = `groups:
  - name: log-errors
    rules:
      - alert: HighErrorLogRate
        expr: sum(rate({cluster="<환경 이름>"} |= "ERROR" [5m])) > 10
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "에러 로그 급증 감지"
          description: "최근 5분간 ERROR 로그가 임계치를 초과했습니다."`;

  // Alertmanager 수신기 — 이 한 블록이 없으면 알람이 발생해도 WMS 로 오지 않는다.
  const alertmanagerYaml = `route:
  receiver: wms-n8n
receivers:
  - name: wms-n8n
    webhook_configs:
      - url: http://<n8n-host>/webhook/alert   # n8n AlertWebhook
        send_resolved: true                    # 해소(resolved) 알람도 전송`;

  // Node-Diag 진단 에이전트 배포 — 각 노드에 DaemonSet 1개.
  const nodeDiagApply = `# (1) 읽기 전용 RBAC — '클러스터 자동 가져오기' 안내대로 이미 적용했다면 생략 가능.
#     (node-diag 접근용 pods/proxy 읽기 권한이 포함되어 있습니다.)
sudo kubectl apply -f mcp-readonly-rbac.yaml

# (2) 진단 에이전트 DaemonSet 배포 (모든 노드에 1개씩)
sudo kubectl apply -f node-diag-agent.yaml

# (3) 확인 — 노드 수만큼 Running 이어야 합니다.
kubectl -n monitoring get pods -l app=node-diag-agent -o wide`;

  // 조치 경로 — SAM 이 승인된 해결책을 API server 로만 실행하기 위한 권한 · 토큰 · 노드 조치 에이전트.
  const nodeActionApply = `# (1) SAM 조치용 권한(sam-actor) — 조회는 넓게, 변경은 허용 목록만. kube-system 변경은 정책으로 차단.
sudo kubectl apply -f sam-actor-rbac.yaml

# (2) 조치용 토큰 꺼내기 → WMS 노드 관리 > 이 클러스터 접속정보 편집 > '조치용 토큰' 칸에 등록
sudo kubectl -n sam get secret sam-actor-token -o jsonpath='{.data.token}' | base64 -d; echo

# (3) 노드 조치 에이전트 DaemonSet — 먼저 파일의 RUN_AS_USER 를 노드에서 명령을 실행할 계정으로 바꿉니다.
sudo kubectl apply -f node-action-agent.yaml

# (4) 확인 — 노드 수만큼 Ready(1/1) 이어야 합니다. Ready 가 아니면 logs 에 이유가 나옵니다.
kubectl -n node-action get pods -o wide`;

  // 사설(HTTP) 레지스트리에서 이미지를 받을 때: 각 노드가 그 레지스트리를 신뢰하도록.
  const registriesYaml = `mirrors:
  "<레지스트리:포트>":              # 예: 10.0.2.122:5000
    endpoint:
      - "http://<레지스트리:포트>"`;

  // 발생부터 WMS 저장까지의 전체 경로.
  const flowDiagram = `Prometheus 룰 / Loki ruler
      └─(발생)─> Alertmanager ─(webhook)─> n8n AlertWebhook
                                                └─> SwitchByStatus
                                                     ├ firing   → ReAct 루프 → WMS 저장(소유 계정에만 표시)
                                                     └ resolved → WMS 상태 갱신

WMS 승인 ─> n8n ─> SAM ─(조치용 토큰)─> API server ─┬ k8s  해결책: kubectl
                                                     └ node 해결책: 해당 노드의 조치 에이전트`;

  return (
    <div className="wms-page wms-page--wide">
      <h1>연동 가이드 — 모니터링 스택 연동</h1>
      <p className="nodes-manager__hint">
        WMS 는 들어오는 알람을 <strong>계정(사용자)별로 격리</strong>합니다. 알람·로그에 어느 계정·환경
        것인지가 실려 있어야 하므로, 각 환경의 <strong>Prometheus(메트릭/알람)</strong> 와{" "}
        <strong>Loki(로그)</strong> 에 <code>cluster</code>·<code>account</code> 라벨을 한 번만 설정하면
        됩니다. 그 뒤로는 모든 알람·로그에 자동으로 붙어 들어옵니다. 아래 순서대로{" "}
        <strong>(1) 라벨 → (2) 알람 룰 → (3) Alertmanager 수신기</strong>까지 설정하면 알람이 WMS 까지
        도달합니다.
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

      {/* 3. Prometheus — 라벨 + 알람 룰 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">3. Prometheus (메트릭·라벨·알람 룰)</h2>
        <p className="cluster-import__sub">
          <strong>① 식별 라벨</strong> — <code>prometheus.yml</code> 의{" "}
          <code>global.external_labels</code> 에 두 라벨을 추가하고 Prometheus 를 reload 하세요. 여기서{" "}
          <code>account</code> 가 알람의 소유 계정을 결정합니다.
        </p>
        <pre>{promYaml}</pre>
        <p className="cluster-import__field-hint">
          한 사용자가 여러 환경을 쓰면 환경마다 <code>cluster</code> 만 다르게 두고{" "}
          <code>account</code> 는 모두 위 값으로 동일하게 둡니다.
        </p>
        <p className="cluster-import__sub">
          <strong>② 알람 룰</strong> — <code>rule_files</code> 에 등록한 룰에서 발생 조건과 메타데이터를
          정의합니다. WMS·ReAct 가 알람을 제대로 처리하려면 아래 필드를 갖춰야 합니다.
        </p>
        <ul className="guide__list">
          <li>
            <code>labels.severity</code> — plan 의 심각도 판단에 반영됩니다.
          </li>
          <li>
            <code>annotations.summary</code>/<code>description</code> — ReAct 초기 프롬프트이자 WMS
            요약의 기반입니다. <strong>구체적일수록 AI 의 조사·진단 품질이 올라갑니다.</strong>
          </li>
          <li>
            <code>alertname</code>·<code>instance</code> — 알람 식별·표시의 기본 키이므로 항상
            포함합니다.
          </li>
        </ul>
        <pre>{promRuleYaml}</pre>
      </section>

      {/* 4. Loki / Promtail — 라벨 + 로그 기반 알람 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">4. Loki (로그·라벨·로그 기반 알람)</h2>
        <p className="cluster-import__sub">
          <strong>① 식별 라벨</strong> — Loki 는 Prometheus 같은 <code>global.external_labels</code> 가
          없습니다. 로그 스트림의 라벨은 <strong>Promtail</strong>(또는 Grafana Alloy)이 붙이므로,
          Promtail 설정의 <code>clients</code> 아래 <code>external_labels</code> 에 같은 값을 넣습니다.
        </p>
        <pre>{promtailYaml}</pre>
        <p className="cluster-import__field-hint">
          Prometheus 와 <strong>똑같이 둘 다</strong> 넣으세요. <code>account</code> 가 없으면 그 로그
          알람이 어느 계정인지 구분되지 않아 n8n·MCP 의 <code>(account, cluster)</code> 라우팅이
          어긋납니다. <code>cluster</code> 는 에이전트가 로그를 환경별로 좁혀 조회하는 데도 쓰입니다.
        </p>
        <p className="cluster-import__sub">
          <strong>② 로그 기반 알람</strong> — Loki <strong>ruler</strong> 에 LogQL 룰을 등록하면 특정
          로그 패턴이 나타날 때 알람을 냅니다. 이 알람도 메트릭 알람과{" "}
          <strong>같은 Alertmanager</strong> 로 보내 동일 경로를 타게 합니다.
        </p>
        <pre>{lokiRuleYaml}</pre>
      </section>

      {/* 5. Alertmanager — WMS 도달 경로 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">5. Alertmanager — 알람을 WMS 로 보내기</h2>
        <p className="cluster-import__sub">
          위 룰에서 발생한 알람이 실제 WMS 파이프라인에 닿으려면 Alertmanager 수신기(receiver)를 n8n
          웹훅으로 연결해야 합니다. <strong>이 블록이 없으면 알람은 발생해도 WMS 로 오지 않습니다.</strong>
        </p>
        <pre>{alertmanagerYaml}</pre>
        <ul className="guide__list">
          <li>
            <code>send_resolved: true</code> — 해소(resolved) 알람까지 보내면 WMS 가 알람의
            firing→resolved 상태 전이를 추적합니다.
          </li>
          <li>
            과도한 <code>group_by</code> 는 지양하세요. ReAct 는 배열의 <strong>첫 알람만</strong>{" "}
            (<code>alerts[0]</code>) 조사하므로, 성격이 다른 알람이 한 그룹으로 묶이면 일부가 조사에서
            누락될 수 있습니다.
          </li>
        </ul>
      </section>

      {/* 6. 노드 에이전트 — 진단(Node-Diag)과 조치(Node-Action) */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">6. 노드 에이전트 — 진단과 조치</h2>
        <p className="cluster-import__sub">
          Prometheus/Loki/K8s API 는 알람의 <strong>증상</strong>은 주지만, 노드에서만 얻을 수 있는{" "}
          <strong>원인</strong>은 못 줍니다 — 어느 디렉터리·파일이 디스크를 먹는지(<code>du</code>),
          삭제됐지만 열려 있어 공간이 안 도는 파일, 커널 oom-killer 상세, 어느 <strong>프로세스</strong>가
          CPU/메모리를 쓰는지, I/O 로 멈춘 프로세스, 이미지 pull 실패 시 노드의 DNS/레지스트리 설정 등.
          이를 각 노드에서 <strong>읽기 전용</strong>으로 수집하는 진단 에이전트를 DaemonSet 으로 배포합니다.
        </p>
        <p className="cluster-import__field-hint">
          Prometheus/Loki 와 달리 <strong>주소·포트를 따로 등록할 필요가 없습니다.</strong> 이미 등록한
          K8s 접속정보를 재사용해, 알람의 <code>node</code> 라벨이 가리키는 노드의 에이전트를{" "}
          <strong>Kubernetes API server 를 경유</strong>해 호출합니다(외부 포트·SSH 불필요).
        </p>
        <pre>{nodeDiagApply}</pre>
        <p className="cluster-import__sub">
          <strong>AI 해결책 실행(조치)</strong> — 운영자가 WMS 에서 승인한 해결책은 SAM 이 이 클러스터의{" "}
          <strong>API server 를 통해서만</strong> 실행합니다. 쿠버네티스 해결책은{" "}
          <strong>조치용 토큰</strong>으로 kubectl 을 실행하고, 노드 해결책은 각 노드의{" "}
          <strong>조치 에이전트</strong>(node-action-agent)가 실행합니다. 노드에 SSH 를 열거나 계정 키를
          맡길 필요가 없습니다.
        </p>
        <pre>{nodeActionApply}</pre>
        <ul className="guide__list">
          <li>
            <strong>조치용 토큰</strong>은 MCP 가 쓰는 <strong>조회 토큰과 별개</strong>입니다. sam-actor
            권한은 Deployment 패치·재시작, 파드 삭제, 노드 cordon, Chaos Mesh 실험 정지 같은 허용 목록뿐이고
            Secret 조회와 kube-system 변경은 막혀 있습니다. 이 토큰이 없으면 이 클러스터에서는 해결책이
            실행되지 않습니다.
          </li>
          <li>
            <code>RUN_AS_USER</code> — 노드 해결책을 실행할 계정입니다. 모든 노드에 같은 이름으로 있고
            로그인 셸과 비밀번호 없는 sudo 가 되어야 합니다. 비우면 root 로 실행합니다. 계정이 없는 노드의
            에이전트는 Ready 가 되지 않으므로 그 노드의 해결책은 실행되지 않습니다.
          </li>
          <li>
            조치 에이전트는 SAM 의 조치용 토큰이 맞는지 API server 로 확인한 요청만 실행하며, 외부 포트를
            열지 않습니다.
          </li>
        </ul>
        <p className="cluster-import__sub">
          <strong>사설 레지스트리(HTTP)에서 이미지를 받는 경우</strong> — 에이전트(진단·조치) 이미지가 퍼블릭
          레지스트리에 있으면 이 단계는 필요 없습니다. 사설 레지스트리가 <strong>평문 HTTP</strong> 라면
          각 노드의 컨테이너 런타임이 그 레지스트리를 신뢰해야 pull 됩니다. k3s 기준으로 모든 노드에서:
        </p>
        <pre>{registriesYaml}</pre>
        <ul className="guide__list">
          <li>
            위 내용을 <code>/etc/rancher/k3s/registries.yaml</code> 로 저장합니다. 에이전트(워커) 노드는
            이 디렉터리가 없을 수 있으니 <code>sudo mkdir -p /etc/rancher/k3s</code> 를 먼저 실행하세요.
          </li>
          <li>
            적용하려면 노드 역할에 맞는 서비스를 재시작합니다 — <strong>서버 노드</strong>는{" "}
            <code>sudo systemctl restart k3s</code>, <strong>워커 노드</strong>는{" "}
            <code>sudo systemctl restart k3s-agent</code>.
          </li>
          <li>
            이 파일(<code>registries.yaml</code>)은 뒤에 이미지 pull 문제를 진단할 때 에이전트가 읽어
            보여주는 대상이기도 합니다.
          </li>
        </ul>
      </section>

      {/* 7. 동작 흐름 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">7. 이렇게 동작합니다</h2>
        <pre>{flowDiagram}</pre>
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
          <li>
            운영자가 승인한 해결책은 SAM 이 그 클러스터의 <strong>조치용 토큰</strong>으로 API server 를
            거쳐 실행합니다 — 쿠버네티스 해결책은 kubectl, 노드 해결책은 해당 노드의 조치 에이전트.
          </li>
        </ol>
      </section>

      {/* 8. 주의 */}
      <section className="cluster-import">
        <h2 className="cluster-import__title">8. 알아둘 점</h2>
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
