// 클러스터 접속정보(Bearer 토큰 등) 저장용 대칭 암호화.
// AES-256-GCM, Node 내장 crypto 만 사용 (의존성 추가 없음 — k8s.ts 와 같은 철학).
//
// 키는 전용 env CLUSTER_SECRET_KEY 를 우선 쓰되, 없으면 이미 필수인 AUTH_SECRET 에서 파생한다.
// → 별도 운영 설정 없이도 동작하고, 원하면 전용 키로 분리할 수 있다.
// scrypt 로 32바이트 키를 만들고 1회 캐싱한다 (session.ts 의 lazy 패턴과 동일하게 모듈 로드 시 검증을 피함).

import crypto from "node:crypto";

const SALT = "wms-cluster-conn-v1";

let cachedKey: Buffer | null = null;
function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = process.env.CLUSTER_SECRET_KEY || process.env.AUTH_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error(
      "CLUSTER_SECRET_KEY (또는 AUTH_SECRET) 가 설정되지 않았거나 너무 짧습니다. " +
        "`openssl rand -hex 32` 로 만들어 .env 에 넣으세요.",
    );
  }
  cachedKey = crypto.scryptSync(secret, SALT, 32);
  return cachedKey;
}

// "v1:<iv b64>:<tag b64>:<ciphertext b64>" 형식 문자열을 돌려준다.
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecret(enc: string): string {
  const parts = enc.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("invalid_ciphertext_format");
  }
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ct = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}
