#!/usr/bin/env bash
#
# 대상 K8s "마스터 노드"에서 실행한다 (admin kubectl 권한 필요).
# infra/rbac/mcp-readonly-rbac.yaml 을 먼저 apply 한 뒤 실행하면,
# mcp-reader ServiceAccount 토큰 기반의 "읽기 전용 kubeconfig" 를 만들어 준다.
# 생성된 파일을 MCP 호스트로 복사해 KUBECONFIG로 지정한다.
#
# 사용 예 (마스터 노드):
#   # API 서버 주소는 MCP 호스트에서 "도달 가능한" 주소로 지정해야 한다.
#   # (k3s 기본 kubeconfig의 https://127.0.0.1:6443 은 외부에서 접근 불가)
#   SERVER=https://<마스터-도달가능-IP>:6443 ./make-kubeconfig.sh
#
set -euo pipefail

NS="${NS:-mcp}"
SA="${SA:-mcp-reader}"
SECRET="${SECRET:-mcp-reader-token}"
OUT="${OUT:-mcp-kubeconfig.yaml}"
SERVER="${SERVER:-}"

KUBECTL="kubectl"
command -v kubectl >/dev/null 2>&1 || KUBECTL="sudo k3s kubectl"   # k3s 폴백

if [ -z "$SERVER" ]; then
  SERVER=$($KUBECTL config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)
  echo "[i] SERVER 미지정 → 현재 컨텍스트 값 사용: ${SERVER:-(없음)}"
  case "$SERVER" in
    *127.0.0.1*|*localhost*)
      echo "[!] 경고: SERVER가 ${SERVER} 입니다. MCP 호스트(다른 서버)에서는 접근 불가합니다."
      echo "    SERVER=https://<마스터-도달가능-IP>:6443 ./make-kubeconfig.sh 로 다시 실행하세요." ;;
  esac
fi

echo "[i] 토큰/CA 추출 중 (ns=$NS secret=$SECRET)"
TOKEN=$($KUBECTL -n "$NS" get secret "$SECRET" -o jsonpath='{.data.token}' | base64 -d)
CA=$($KUBECTL -n "$NS" get secret "$SECRET" -o jsonpath='{.data.ca\.crt}')

if [ -z "$TOKEN" ] || [ -z "$CA" ]; then
  echo "[x] 토큰/CA를 찾지 못했습니다. mcp-readonly-rbac.yaml 을 먼저 apply 했는지 확인하세요." >&2
  exit 1
fi

cat > "$OUT" <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: target-cluster
    cluster:
      server: ${SERVER}
      certificate-authority-data: ${CA}
contexts:
  - name: mcp
    context:
      cluster: target-cluster
      user: mcp-reader
current-context: mcp
users:
  - name: mcp-reader
    user:
      token: ${TOKEN}
EOF

chmod 600 "$OUT"
echo "[✓] 생성 완료: $OUT"
echo "    1) 이 파일을 MCP 호스트로 복사:   scp $OUT user@<mcp-host>:/opt/mcp/mcp-kubeconfig.yaml"
echo "    2) MCP 호스트에서:               export KUBECONFIG=/opt/mcp/mcp-kubeconfig.yaml"
echo "    3) 검증:                         kubectl get nodes && kubectl get pods -A"
