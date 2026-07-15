# Chaos Mesh 장애 주입 실험 (before 베이스라인)

현재 워크플로우는 **Prometheus alert 규칙**이 트리거입니다(=before). 앞으로 **K8s가 이상을
감지하면**(이벤트/파드·노드 상태) 워크플로우가 도는 구조(=after)로 바꾸는 것이 목표이고,
이 실험은 그 **before 상태의 감지 커버리지**를 측정합니다.

## 왜 이 4개인가 — before/after 2×2 매트릭스

|  | **after 감지 O** (K8s 이벤트/상태) | **after 감지 X** |
|---|---|---|
| **before 감지 O** (현 alert 규칙) | ① OOMKilled, ② CrashLoopBackOff | — |
| **before 감지 X** | **④ 파드 churn (마이그레이션 이득)** | ③ 네트워크 지연 (천장) |

- **①②** — before 도 after 도 잡는 baseline(대조군).
- **④** — before 는 놓치지만 K8s 는 아는 것 → **after 전환으로 새로 닫히는 gap.**
- **③** — before 도 after 도 못 잡음(K8s 가 지연을 인지 못 함) → **천장(한계).**

모두 Chaos Mesh 네이티브 장애다.

## 파일

| 파일 | 장애 | 발화 기대(before) |
|---|---|---|
| `victim.yaml` | 대상 Deployment(limit 128Mi, probe 없음) | — |
| `f1-oom.yaml` | ① OOMKilled | `PodOOMKilled` (~1m, 정확) |
| `f2-crashloop.yaml` | ② CrashLoopBackOff | `PodCrashLooping` (~2–3m, 정확) |
| `f3-netdelay.yaml` | ③ 네트워크 지연 | 없음(사각지대) |
| `f4-podkill-churn.yaml` | ④ 파드 churn | 없음(임계 미달) |

## 실행 절차 (한 번에 하나, 완료 후 정리)

사전: victim 배포.
```bash
kubectl apply -f victim.yaml
kubectl -n default get pods -l app=chaos-victim -o wide
```

공통 관찰창(별도 터미널):
```bash
kubectl -n default get pods -l app=chaos-victim -w
watch -n5 'kubectl get events -n default --sort-by=.lastTimestamp | tail -20'
# + Prometheus /alerts, n8n Executions 화면 병행
```

장애별:
```bash
# ① OOM — duration 만료로 자동 복구
kubectl apply -f f1-oom.yaml            # ~1분 뒤 PodOOMKilled 확인

# ② CrashLoop — 확인 후 반드시 삭제
kubectl apply -f f2-crashloop.yaml      # ~2~3분 뒤 PodCrashLooping 확인
kubectl -n default delete schedule f2-crashloop

# ③ 네트워크 — 5분 넘게 봐도 신규 alert 없음(사각지대) 확인, 20분 뒤 자동 복구
kubectl apply -f f3-netdelay.yaml

# ④ churn — 파드 이름/AGE 계속 리셋, 이벤트에 Killing/Created 반복,
#           그러나 DeploymentReplicasMismatch 는 firing 안 됨 확인
kubectl apply -f f4-podkill-churn.yaml
kubectl -n default delete schedule f4-podkill-churn
```

## before 측정 시트 (after 비교 기준)

| 항목 | ① OOM | ② CrashLoop | ③ Net delay | ④ churn |
|---|---|---|---|---|
| before 트리거? (Y/N) | Y | Y | **N** | **N** |
| T_trigger (주입→AlertWebhook) | ~1m | ~2–3m | — | — |
| 발화 alert / 원인 정밀도 | PodOOMKilled / 정확 | PodCrashLooping / 정확 | 없음 | 없음 |
| K8s 네이티브 신호(=after 후보) | OOMKilling 이벤트 | BackOff 이벤트 | **없음(천장)** | **Killing/Created 이벤트** |
| ReAct 진단 품질 | | | | |
| T_resolve (SAM 조치 후) | | | | |

마지막 두 신호 행이 핵심: ④는 "K8s 신호는 있는데 before 가 못 봄"(after 로 닫힘),
③은 "K8s 신호조차 없음"(after 로도 못 닫는 천장).

## 정리 / 안전

```bash
kubectl -n default delete schedule f2-crashloop f4-podkill-churn --ignore-not-found
kubectl -n default delete stresschaos f1-oom --ignore-not-found
kubectl -n default delete networkchaos f3-netdelay --ignore-not-found
kubectl -n default delete deploy chaos-victim
```

- 모든 selector 를 `app=chaos-victim` 로 스코프 고정 → 실서비스 오폭 방지.
- StressChaos/NetworkChaos 는 `duration` 으로 자동 회수, Schedule 두 개는 수동 delete.
- 한 번에 하나씩(신호 혼선 방지).
