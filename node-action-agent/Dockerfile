# node-action-agent 이미지
# 각 노드에 DaemonSet 으로 배포되어, SAM 이 승인된 노드 해결책을 그 노드에서 실행하게 하는 agent.
#
#  - Python 표준 라이브러리만 사용 → pip 의존성 없음
#  - nsenter(util-linux)로 호스트 네임스페이스에 들어가 실행 — Debian slim 기본 포함, 빌드 때 확인
#  - 멀티 아키텍처(amd64 / arm64): 아키 종속 바이너리를 따로 받지 않는다

FROM python:3.11-slim

WORKDIR /opt/agent

RUN nsenter --version

COPY agent.py .

# 수신 포트 (apiserver pods/proxy 로만 접근. hostPort 노출 안 함)
EXPOSE 9102

ENV AGENT_PORT=9102 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

CMD ["python3", "agent.py"]
