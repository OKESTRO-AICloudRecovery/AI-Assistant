FROM node:24-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

FROM node:24-alpine AS builder
WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=deps /app/node_modules ./node_modules
COPY . .

RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=9100
ENV HOSTNAME=0.0.0.0

RUN apk add --no-cache openssh-client

# kubectl: k8s 해결책 apiserver 경로(K8S_EXEC_MODE=apiserver)에서 SAM 안에서 실행한다.
# 버전은 클러스터(k3s v1.36)에 맞추고, 공식 sha256 으로 받은 파일을 검증한다.
ARG KUBECTL_VERSION=v1.36.2
ARG TARGETARCH
RUN apk add --no-cache --virtual .fetch curl \
 && ARCH="${TARGETARCH:-amd64}" \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl" \
 && echo "$(curl -fsSL "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/kubectl \
 && apk del .fetch \
 && kubectl version --client

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

EXPOSE 9100

CMD ["node", "server.js"]
