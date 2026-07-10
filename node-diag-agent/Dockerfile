# node-diag-agent 이미지
# 고객사 클러스터의 각 노드에 DaemonSet 으로 배포되는 read-only 진단 agent.
#
# 특징:
#  - Python 표준 라이브러리만 사용 → pip 의존성 없음
#  - du/df 는 base 이미지(coreutils)에 이미 포함 → 추가 설치 없음
#  - 멀티 아키텍처(amd64 / arm64): buildx 가 주입하는 값으로 그대로 동작 (아키 종속 바이너리 없음)

FROM python:3.11-slim

WORKDIR /opt/agent

COPY agent.py .

# 수신 포트 (Kubernetes API server 의 pods/proxy 로만 접근됨. hostPort 노출 안 함)
EXPOSE 9101

ENV HOST_ROOT=/host/root \
    HOST_PROC=/host/proc \
    AGENT_PORT=9101

CMD ["python3", "agent.py"]
