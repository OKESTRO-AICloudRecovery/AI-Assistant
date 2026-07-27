import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { ulid } from "ulid";

const prisma = new PrismaClient();

async function main() {
  await prisma.alertLog.deleteMany();
  await prisma.alert.deleteMany();
  await prisma.node.deleteMany();
  await prisma.user.deleteMany();

  // 사용자 — id 는 ULID(정식 식별자), loginId 가 로그인 폼에서 입력하는 사람이 읽는 아이디.
  // admin 의 ULID 는 데모 노드 ownerId 연결과 external_labels 가이드 확인에 쓰이므로 변수로 잡아둔다.
  const adminId = ulid();
  await prisma.user.createMany({
    data: [
      {
        id: adminId,
        loginId: "admin",
        password: await bcrypt.hash("admin", 10),
        name: "관리자",
      },
      {
        id: ulid(),
        loginId: "ops01",
        password: await bcrypt.hash("ops01", 10),
        name: "운영자 1",
      },
    ],
  });
  console.log("Seed users: admin.id =", adminId);

  // 사용자 스크린샷의 [103] DiskAlmostFull 알람 그대로 재현
  // (id 시퀀스를 맞추려고 일부러 102개의 더미를 미리 채우진 않고,
  //  앞 두 건 + 본건 = 3건만 만든 뒤 첫 알람 id를 101로 align 시킨다)
  // SQLite는 sqlite_sequence 로 autoincrement 다음 값을 제어하므로
  // 직접 id 를 넣어 만든다.

  // 안 본 알람: 본건(DiskAlmostFull) — Labels/Annotations + plan(아직 없음... 사실 스크린샷엔 plan 보임)
  // 사용자 스크린샷 3번째: 원본 Alert 라벨/어노테이션 + 알람 해결 계획(JSON) 포함된 unseen 상태
  const diskAlertLabels = {
    alertname: "DiskAlmostFull",
    device: "/dev/mmcblk0p2",
    fstype: "ext4",
    instance: "100.90.177.14:9100",
    job: "node-exporter",
    mountpoint: "/",
    severity: "critical",
  };
  const diskAlertAnnotations = {
    description:
      "Filesystem / is above 40% usage for more than 1 minutes on 100.90.177.14:9100.",
    summary: "Disk almost full on 100.90.177.14:9100 (/)",
  };
  const diskAlertPlan = {
    version: "1.0",
    prechecks: [
      {
        id: "check_disk_usage",
        command: "df -h / || df -h | grep '/dev/mmcblk0p2' || true",
        description: "Verify filesystem usage",
      },
    ],
    actions: [
      {
        id: "clean_up_logs",
        command:
          "find /var/log -type f -name '*.log' -size +100M -printf '%p\\n' | head -n 20 | xargs -r truncate -s 0 || true",
        description: "Truncate large log files to free disk space",
      },
    ],
    rollback: [
      {
        id: "none",
        command: null,
        description: "No rollback necessary because no persistent changes were made.",
      },
    ],
  };

  // id 를 103 으로 직접 지정 — 스크린샷의 [103] 표기와 동일하게.
  const disk = await prisma.alert.create({
    data: {
      id: 103,
      name: "DiskAlmostFull",
      severity: "critical",
      instance: "100.90.177.14:9100",
      summary: "Disk almost full on 100.90.177.14:9100 (/)",
      koSummary: "100.90.177.14 노드의 루트 디스크(/) 사용량이 임계치를 초과했습니다.",
      category: "Disk",
      labels: JSON.stringify(diskAlertLabels),
      annotations: JSON.stringify(diskAlertAnnotations),
      status: "unseen",
    },
  });
  await prisma.alertLog.create({
    data: {
      alertId: disk.id,
      plan: JSON.stringify(diskAlertPlan),
      koPlanSummary:
        "100MB 이상 대용량 로그 파일을 truncate 하여 / 파일시스템 여유 공간을 확보합니다.",
    },
  });

  // 수행 중 알람 1건
  const inprog = await prisma.alert.create({
    data: {
      id: 101,
      name: "HighCPUUsage",
      severity: "warning",
      instance: "web-01.prod:9100",
      summary: "CPU usage > 95% for 5m on web-01.prod.",
      koSummary: "web-01.prod 인스턴스에서 5분간 CPU 사용률이 95%를 넘었습니다.",
      category: "CPU",
      labels: JSON.stringify({
        alertname: "HighCPUUsage",
        instance: "web-01.prod:9100",
        job: "node-exporter",
        severity: "warning",
      }),
      annotations: JSON.stringify({
        summary: "High CPU usage on web-01.prod",
        description: "5분간 평균 CPU 사용률이 95% 를 초과했습니다.",
      }),
      status: "in_progress",
    },
  });
  await prisma.alertLog.create({
    data: {
      alertId: inprog.id,
      plan: JSON.stringify({
        version: "1.0",
        prechecks: [{ id: "uptime", command: "uptime", description: "현재 부하 확인" }],
        actions: [
          {
            id: "restart_app",
            command: "systemctl restart web-app",
            description: "워커 재시작",
          },
        ],
        rollback: [{ id: "none", command: null, description: "재시작은 즉시 복구되므로 별도 롤백 없음" }],
      }),
      koPlanSummary: "현재 부하를 점검한 뒤 web-app 워커를 재시작하여 CPU 사용률을 정상화합니다.",
      isApprove: true,
    },
  });

  // 수행됨 알람 1건 (계획 + 결과 포함)
  const done = await prisma.alert.create({
    data: {
      id: 102,
      name: "PodCrashLoopBackOff",
      severity: "critical",
      instance: "k8s/orders-7d9c5",
      summary: "Pod orders-7d9c5 has restarted 7 times in the last hour.",
      koSummary: "orders-7d9c5 Pod 가 최근 1시간 내 7회 이상 재시작되었습니다.",
      category: "Pod",
      labels: JSON.stringify({
        alertname: "PodCrashLoopBackOff",
        namespace: "default",
        pod: "orders-7d9c5",
        severity: "critical",
      }),
      annotations: JSON.stringify({
        summary: "orders Pod crashloop",
        description: "재시작 7회 이상",
      }),
      status: "done",
    },
  });
  await prisma.alertLog.create({
    data: {
      alertId: done.id,
      plan: JSON.stringify({
        version: "1.0",
        prechecks: [],
        actions: [
          { id: "rollout_restart", command: "kubectl rollout restart deploy/orders", description: "롤링 재시작" },
        ],
        rollback: [],
      }),
      result: JSON.stringify({
        status: "ok",
        appliedAt: "2026-05-07T04:55:00Z",
        notes: "재시작 후 정상화 확인",
      }),
      koPlanSummary: "orders Deployment 를 롤링 재시작하여 CrashLoopBackOff 상태를 해소합니다.",
      koResultSummary: "롤링 재시작 후 Pod 가 정상 기동되어 알람이 해소되었습니다.",
      // ReAct 루프에서 AI 가 호출한 MCP 도구 사용 내역 데모 — 상세 화면 "도구 사용 내역 보기"로 확인.
      toolCalls: JSON.stringify({
        mode: "create",
        iterations: 3,
        conclusion:
          "orders Pod 는 메모리 한도(256Mi)를 초과해 OOMKilled(exitCode 137)로 반복 종료되고 있었습니다. 우선 롤링 재시작으로 즉시 안정화한 뒤, 근본 원인인 메모리 한도 상향을 후속 조치로 제안합니다.",
        calls: [
          {
            tool: "get_pod_status",
            server: "k8s",
            args: { namespace: "default", pod: "orders-7d9c5" },
            turn: 0,
            purpose:
              "CrashLoopBackOff 원인을 좁히기 위해, orders-7d9c5 Pod 의 재시작 횟수와 마지막 종료(lastState.terminated) 사유·종료 코드를 확인한다.",
            result:
              '{"phase":"Running","restartCount":7,"lastState":{"terminated":{"reason":"Error","exitCode":137}}}',
            finding:
              "restartCount=7, 마지막 종료 코드 137(=128+9, SIGKILL). OOMKill 가능성이 높다.",
          },
          {
            tool: "query_loki",
            server: "loki",
            args: { query: '{pod="orders-7d9c5"} |= "OOM"', limit: 50 },
            turn: 0,
            purpose:
              'exitCode 137 이 OOMKill 을 의심하게 하므로, LogQL 쿼리 {pod="orders-7d9c5"} |= "OOM" 로 컨테이너 로그에서 실제 OOM 종료 흔적을 찾는다.',
            // 긴 결과 예시 — 상세 화면에서 "전체 결과 보기" 토글로 펼쳐진다.
            result: Array.from(
              { length: 12 },
              (_, i) =>
                `ts=2026-05-07T04:5${i % 6}:0${i % 9}Z level=error pod=orders-7d9c5 msg="container killed" reason=OOMKilled memory.limit=256Mi memory.usage=255.${i}Mi restartCount=${i}`,
            ).join("\n"),
            finding:
              "reason=OOMKilled 로그가 반복적으로 찍혀 있고 memory.limit=256Mi 근처에서 종료된다. OOM 확정.",
          },
          {
            tool: "query_prometheus",
            server: "prometheus",
            args: {
              query:
                'container_memory_working_set_bytes{pod="orders-7d9c5"}',
            },
            turn: 1,
            purpose:
              "OOM 을 수치로 확증하기 위해, container_memory_working_set_bytes 메트릭으로 실제 working set 메모리가 256Mi(268435456 byte) 한도에 얼마나 근접하는지 조회한다.",
            result:
              '{"metric":{"pod":"orders-7d9c5"},"value":[1715053200,"268435456"]}',
            finding:
              "working set 이 정확히 268435456 byte(=256Mi)로 한도에 도달. 메모리 한도 부족이 원인으로 확정.",
          },
        ],
      }),
      isApprove: true,
    },
  });

  // 모의 노드 — 메인 그리드 데모용. seed 알람의 instance / labels 와 일부 매칭시켜
  // 페이지를 열자마자 색이 칠해진 노드를 볼 수 있게 한다. 운영에서는 /nodes 페이지로 직접 등록 가능.
  // 총 100개: host 50 (Prod/Stage/Edge/DB), cluster 5, deployment 20 (3개 네임스페이스), pod 25 (3개 네임스페이스).
  // 데모 노드는 모두 admin 계정 소유 — 다른 계정으로 로그인하면 자기 노드 그리드는 비어 있다.
  const nodeData = buildSeedNodes().map((n) => ({ ...n, ownerId: adminId }));
  await prisma.node.createMany({ data: nodeData });

  const counts = {
    users: await prisma.user.count(),
    alerts: await prisma.alert.count(),
    alertLogs: await prisma.alertLog.count(),
    nodes: await prisma.node.count(),
  };
  console.log("Seed complete:", counts);
}

// 노드를 그룹별로 적당히 분산해서 만든다 (총 ~80개).
// Pod 종류는 폐기 — pod 이름이 매번 바뀌어 사전 등록이 무의미.
// Deployment 단위 노드가 pod 라벨에서 자동으로 deployment 이름을 추론해 매칭한다.
// - 일부는 기존 seed 알람(instance / labels)과 매칭되어 색이 들어오도록 한다.
//   * edge-rpi-01 (ip 100.90.177.14): DiskAlmostFull 매칭
//   * web-01.prod (host): HighCPUUsage 매칭
//   * deployment orders (ns default, cluster k8s-prod): PodCrashLoopBackOff 매칭 (pod orders-7d9c5 → orders 추론)
// - 실제 운영 페이로드 형태 (cluster=company-k3s, instance=k3s-worker-svc 등) 와도 매칭되도록
//   k3s-worker-svc / k3s-master 호스트, company-k3s 클러스터, fault-crashloop deployment 도 등록.
type SeedNode = {
  kind: string;
  name: string;
  group: string;
  ip?: string;
  hostname?: string;
  cluster?: string;
  namespace?: string;
  ownerId?: string;
};

function pad(n: number, w = 2): string {
  return n.toString().padStart(w, "0");
}

function buildSeedNodes(): SeedNode[] {
  const nodes: SeedNode[] = [];

  // ── Host 50개 ─────────────────────────────────────────────
  // WMS-Prod 25: web/db/cache mix (10.0.x.x 대역)
  // 첫 번째는 기존 알람(HighCPUUsage instance: web-01.prod) 과 매칭
  nodes.push({
    kind: "host",
    name: "web-01.prod",
    group: "WMS-Prod",
    hostname: "web-01.prod",
    ip: "10.0.1.1",
  });
  for (let i = 2; i <= 11; i++) {
    nodes.push({
      kind: "host",
      name: `web-${pad(i)}.prod`,
      group: "WMS-Prod",
      hostname: `web-${pad(i)}.prod`,
      ip: `10.0.1.${i}`,
    });
  }
  for (let i = 1; i <= 8; i++) {
    nodes.push({
      kind: "host",
      name: `db-${pad(i)}.prod`,
      group: "WMS-Prod",
      hostname: `db-${pad(i)}.prod`,
      ip: `10.0.2.${i + 20}`,
    });
  }
  for (let i = 1; i <= 6; i++) {
    nodes.push({
      kind: "host",
      name: `cache-${pad(i)}.prod`,
      group: "WMS-Prod",
      hostname: `cache-${pad(i)}.prod`,
      ip: `10.0.3.${i + 40}`,
    });
  }

  // WMS-Stage 15
  for (let i = 1; i <= 15; i++) {
    nodes.push({
      kind: "host",
      name: `stage-${pad(i)}`,
      group: "WMS-Stage",
      hostname: `stage-${pad(i)}.stg`,
      ip: `10.1.0.${i + 10}`,
    });
  }

  // Edge-RPi 10 (첫 번째는 DiskAlmostFull 매칭)
  nodes.push({
    kind: "host",
    name: "edge-rpi-01",
    group: "Edge-RPi",
    ip: "100.90.177.14",
    hostname: "edge-rpi-01",
  });
  for (let i = 2; i <= 10; i++) {
    nodes.push({
      kind: "host",
      name: `edge-rpi-${pad(i)}`,
      group: "Edge-RPi",
      hostname: `edge-rpi-${pad(i)}`,
      ip: `100.90.177.${i + 13}`,
    });
  }

  // ── 실제 운영 페이로드용 호스트 (company-k3s 클러스터 + k3s-master / k3s-worker-svc / k3s-worker-mnt) ──
  // DiskAlmostFull / PodNotReady / PodCrashLooping / LogPanicDetected 같은 알람의
  // instance / node / targetHost / internal_ip 라벨과 매칭됨.
  nodes.push({
    kind: "host",
    name: "k3s-master",
    group: "company-k3s",
    hostname: "k3s-master",
    ip: "10.0.2.42",
  });
  nodes.push({
    kind: "host",
    name: "k3s-worker-svc",
    group: "company-k3s",
    hostname: "k3s-worker-svc",
    ip: "10.0.2.44",
  });
  nodes.push({
    kind: "host",
    name: "k3s-worker-mnt",
    group: "company-k3s",
    hostname: "k3s-worker-mnt",
    ip: "10.0.2.43",
  });

  // ── Cluster 6 ─────────────────────────────────────────────
  const clusterGroups: { name: string; group: string }[] = [
    { name: "k8s-prod", group: "k8s" },
    { name: "k8s-stage", group: "k8s" },
    { name: "k8s-edge", group: "k8s" },
    { name: "k8s-batch", group: "k8s" },
    { name: "k8s-data", group: "k8s" },
    // 실제 운영 페이로드의 cluster 라벨
    { name: "company-k3s", group: "company" },
  ];
  for (const c of clusterGroups) {
    nodes.push({ kind: "cluster", name: c.name, group: c.group, cluster: c.name });
  }

  // ── Deployment 20 + α ────────────────────────────────────────
  // k8s/default 8, k8s/payments 6, k8s/orders 6
  const deployNames = [
    "orders", "payments", "users", "shipping", "billing",
    "catalog", "search", "notifications", "auth", "gateway",
    "inventory", "warehouse", "reports", "analytics", "scheduler",
    "media", "cdn-sync", "metrics", "logger", "tracing",
  ];
  for (let i = 0; i < 8; i++) {
    nodes.push({
      kind: "deployment",
      name: deployNames[i],
      group: "k8s/default",
      cluster: "k8s-prod",
      namespace: "default",
    });
  }
  for (let i = 8; i < 14; i++) {
    nodes.push({
      kind: "deployment",
      name: deployNames[i],
      group: "k8s/payments",
      cluster: "k8s-prod",
      namespace: "payments",
    });
  }
  for (let i = 14; i < 20; i++) {
    nodes.push({
      kind: "deployment",
      name: deployNames[i],
      group: "k8s/orders",
      cluster: "k8s-prod",
      namespace: "orders",
    });
  }

  // 실제 페이로드용 deployment — fault-crashloop (company-k3s/default)
  // PodNotReady, PodCrashLooping 의 pod 이름 prefix 가 fault-crashloop 라 자동 매칭.
  nodes.push({
    kind: "deployment",
    name: "fault-crashloop",
    group: "company-k3s/default",
    cluster: "company-k3s",
    namespace: "default",
  });
  // LogPanicDetected 의 pod=metrics-server-... 도 잡히도록.
  nodes.push({
    kind: "deployment",
    name: "metrics-server",
    group: "company-k3s/kube-system",
    cluster: "company-k3s",
    namespace: "kube-system",
  });

  return nodes;
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
