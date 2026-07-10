# MCP Server Docker 이미지
# Prometheus / Loki / Kubernetes 3개 MCP 서버를 HTTP transport로 동시에 실행한다.
#
# 특징:
#  - 애플리케이션 코드는 Python 표준 라이브러리만 사용 → pip 의존성 없음
#  - k8s_mcp 는 컨테이너 내부의 kubectl 바이너리를 호출 → kubectl 설치 필수
#  - 멀티 아키텍처 지원(amd64 / arm64): buildx 가 주입하는 TARGETARCH 사용

FROM python:3.11-slim

# buildx 가 자동 주입 (amd64 / arm64). 단일 docker build 시 기본값 amd64.
ARG TARGETARCH=amd64

WORKDIR /opt/mcp

# curl: kubectl 다운로드 + healthcheck 용 / ca-certificates: TLS
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# kubectl 설치 (빌드 대상 아키텍처에 맞춰 자동 선택)
RUN KVER="$(curl -fsSL https://dl.k8s.io/release/stable.txt)" \
    && curl -fsSLO "https://dl.k8s.io/release/${KVER}/bin/linux/${TARGETARCH}/kubectl" \
    && install -m 0755 kubectl /usr/local/bin/kubectl \
    && rm -f kubectl \
    && kubectl version --client=true

# Python 의존성 먼저 설치 (코드보다 앞서 복사 → 레이어 캐시 활용)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# mcp_server 코드 복사
COPY . .

# run_all.sh 실행 권한 보장
RUN chmod +x run_all.sh

# 포트: 8081 Prometheus / 8082 Loki / 8083 Kubernetes / 8084 Node-Diag
EXPOSE 8081 8082 8083 8084

# 모든 인터페이스에서 수신 (컨테이너 외부 노출용)
ENV MCP_HTTP_HOST=0.0.0.0 \
    PYTHON=python3

# 4개 서버 동시 기동 (하나라도 죽으면 전체 종료 → restart 정책이 재기동)
CMD ["./run_all.sh"]
