"""
멀티테넌트 접속정보 로더
========================
여러 고객사의 클러스터를 다루기 위해, MCP tool 은 호출 시 `cluster` 인자(=고객사 클러스터명)를
받아 이 모듈로 해당 고객사의 backend 접속정보를 가져온다.

접속정보는 WMS 가 PostgreSQL `nodes` 테이블의 cluster 종류 노드 `metadata`(JSON 문자열)에
AES-256-GCM 으로 암호화해 저장한다. 이 모듈은 그 DB 에 직접 붙어 복호화한다.

WMS(wms/src/lib/crypto.ts) 와 반드시 호환되어야 하는 부분:
  - key  = scrypt(secret, salt="wms-cluster-conn-v1", N=16384, r=8, p=1, dklen=32)
           secret = env CLUSTER_SECRET_KEY (없으면 AUTH_SECRET) — WMS 와 동일 값이어야 함
  - 암호문 포맷 = "v1:<iv b64>:<tag b64>:<ciphertext b64>"  (iv 12B, GCM tag 16B)

저장 스키마 (wms/src/lib/clusterConn.ts 의 StoredConn):
  metadata.conn = {
    apiUrl, ca?, insecure?, tokenEnc,                         # k8s
    prometheus?: { url, username?, passwordEnc? },
    loki?:       { url, orgId?, username?, passwordEnc? },
  }
"""

import os
import json
import time
import base64
import hashlib
import logging
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode, quote

import psycopg
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger(__name__)

# WMS crypto.ts 와 동일해야 하는 상수
_SALT = b"wms-cluster-conn-v1"
_SCRYPT_N = 16384
_SCRYPT_R = 8
_SCRYPT_P = 1
_KEY_LEN = 32

# load_cluster_conn 결과 캐시 TTL (초). 매 tool 호출마다 DB 를 때리지 않도록.
_CACHE_TTL = 30.0


class ClusterConnError(Exception):
    """접속정보 조회/복호화 실패. tool 핸들러가 사용자에게 그대로 노출해도 되는 메시지."""


# ──────────────────────────────────────────────
# 키 파생 / 복호화
# ──────────────────────────────────────────────

_cached_key: bytes | None = None


def _derive_key() -> bytes:
    """WMS 와 동일한 scrypt 파라미터로 32바이트 키를 만든다 (1회 캐싱)."""
    global _cached_key
    if _cached_key is not None:
        return _cached_key

    secret = os.environ.get("CLUSTER_SECRET_KEY") or os.environ.get("AUTH_SECRET")
    if not secret or len(secret) < 16:
        raise ClusterConnError(
            "CLUSTER_SECRET_KEY (또는 AUTH_SECRET) 가 설정되지 않았거나 너무 짧습니다. "
            "WMS 와 동일한 값을 환경변수로 넣으세요."
        )
    _cached_key = hashlib.scrypt(
        secret.encode("utf-8"),
        salt=_SALT,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_KEY_LEN,
        maxmem=128 * 1024 * 1024,
    )
    return _cached_key


def decrypt_secret(enc: str) -> str:
    """WMS encryptSecret 이 만든 'v1:iv:tag:ct' 문자열을 평문으로 복호화한다."""
    parts = enc.split(":")
    if len(parts) != 4 or parts[0] != "v1":
        raise ClusterConnError("invalid_ciphertext_format")
    iv = base64.b64decode(parts[1])
    tag = base64.b64decode(parts[2])
    ct = base64.b64decode(parts[3])
    # cryptography 의 AESGCM 은 (ciphertext || tag) 를 받는다 (Node 는 분리 저장).
    try:
        plain = AESGCM(_derive_key()).decrypt(iv, ct + tag, None)
    except Exception as e:  # InvalidTag 등 → 키 불일치가 대부분
        raise ClusterConnError(
            f"복호화 실패({e.__class__.__name__}). CLUSTER_SECRET_KEY 가 WMS 와 같은지 확인하세요."
        )
    return plain.decode("utf-8")


# ──────────────────────────────────────────────
# DB 접근
# ──────────────────────────────────────────────


def _conninfo() -> str:
    """
    Prisma 의 DATABASE_URL 을 psycopg(libpq)가 받아들이는 형태로 정리한다.
    Prisma 전용 쿼리 파라미터(schema 등)는 libpq 가 모르므로 제거하고,
    schema 는 search_path 옵션으로 옮긴다.
    """
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise ClusterConnError("DATABASE_URL 이 설정되지 않았습니다.")

    parts = urlsplit(url)
    if not parts.query:
        return url

    q = dict(parse_qsl(parts.query))
    schema = q.pop("schema", None)
    q.pop("connection_limit", None)
    q.pop("pool_timeout", None)
    q.pop("pgbouncer", None)
    if schema:
        # 기존 options 에 search_path 를 덧붙이지 않고 단순 지정 (대개 public)
        q.setdefault("options", f"-c search_path={schema}")
    # quote_via=quote 로 공백을 %20 으로 인코딩한다. 기본 quote_plus 는 공백을 '+' 로 만들어
    # libpq 가 'options=-c+search_path=public' 을 '+search_path' 파라미터로 오해한다.
    return urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urlencode(q, quote_via=quote), parts.fragment)
    )


def _fetch_metadata(cluster: str, account: str | None = None) -> str | None:
    """cluster 종류 노드의 metadata JSON 문자열을 조회한다. 없으면 None.

    고객사는 WMS 계정(nodes.owner_id)으로 격리되므로, account 가 주어지면 그 계정으로 한정한다.
    account 가 없고 같은 cluster 이름이 여러 계정에 걸쳐 등록돼 있으면 어느 고객사인지 모호하므로
    ClusterConnError 를 던진다 (이름만으로 조회해 다른 고객사 backend 로 새는 것을 막는다)."""
    with psycopg.connect(_conninfo(), connect_timeout=10) as conn:
        with conn.cursor() as cur:
            if account:
                cur.execute(
                    "SELECT metadata FROM nodes "
                    "WHERE kind = 'cluster' AND cluster = %s AND owner_id = %s "
                    "ORDER BY updated_at DESC LIMIT 1",
                    (cluster, account),
                )
                row = cur.fetchone()
                return row[0] if row else None

            # account 미지정: 같은 이름이 여러 계정에 있으면 모호 → 에러 (교차 테넌트 방지)
            cur.execute(
                "SELECT metadata, owner_id FROM nodes "
                "WHERE kind = 'cluster' AND cluster = %s "
                "ORDER BY updated_at DESC",
                (cluster,),
            )
            rows = cur.fetchall()
    if not rows:
        return None
    if len({r[1] for r in rows}) > 1:
        raise ClusterConnError(
            f"cluster '{cluster}' 가 여러 고객사 계정에 등록돼 있습니다. "
            "account 인자로 고객사 계정(WMS 로그인 ID = owner_id)을 지정하세요."
        )
    return rows[0][0]


# ──────────────────────────────────────────────
# 공개 API
# ──────────────────────────────────────────────

# (account, cluster) -> (expires_at, conn_dict)
_cache: dict[tuple[str, str], tuple[float, dict]] = {}


def _build_conn(metadata_raw: str, cluster: str) -> dict:
    """metadata JSON → 복호화된 접속정보 dict."""
    try:
        meta = json.loads(metadata_raw) if metadata_raw else {}
    except json.JSONDecodeError:
        meta = {}
    c = (meta or {}).get("conn") or {}

    if not c:
        raise ClusterConnError(
            f"cluster '{cluster}' 에 저장된 접속정보(conn)가 없습니다. "
            "WMS 에서 이 대상의 K8s/Prometheus/Loki 접속정보를 등록하세요."
        )

    result: dict = {
        "cluster": cluster,
        "k8s": None,
        "prometheus": None,
        "loki": None,
    }

    # K8s 는 선택. apiUrl+token 이 있을 때만 채운다 (없는 대상 = 비-클러스터 인프라).
    if c.get("apiUrl") and c.get("tokenEnc"):
        result["k8s"] = {
            "apiUrl": c["apiUrl"],
            "token": decrypt_secret(c["tokenEnc"]),
            "ca": c.get("ca"),
            "insecure": bool(c.get("insecure")),
        }

    prom = c.get("prometheus")
    if prom and prom.get("url"):
        result["prometheus"] = {
            "url": prom["url"],
            "username": prom.get("username"),
            "password": decrypt_secret(prom["passwordEnc"]) if prom.get("passwordEnc") else None,
        }

    loki = c.get("loki")
    if loki and loki.get("url"):
        result["loki"] = {
            "url": loki["url"],
            "orgId": loki.get("orgId"),
            "username": loki.get("username"),
            "password": decrypt_secret(loki["passwordEnc"]) if loki.get("passwordEnc") else None,
        }

    return result


def load_cluster_conn(cluster: str, account: str | None = None) -> dict:
    """
    고객사 클러스터명으로 접속정보를 반환한다 (짧은 TTL 캐시).

    account(=WMS 계정 owner_id)를 주면 그 고객사로 한정한다. 멀티테넌트에서 같은 cluster
    이름이 여러 계정에 걸칠 수 있으므로, 격리를 위해 가능하면 항상 account 를 넘기는 것을 권장한다.

    반환:
      {
        "cluster": str,
        "k8s": {"apiUrl","token","ca","insecure"},
        "prometheus": {"url","username","password"} | None,
        "loki":       {"url","orgId","username","password"} | None,
      }
    실패 시 ClusterConnError.
    """
    if not cluster or not str(cluster).strip():
        raise ClusterConnError("cluster 인자는 필수입니다 (조회할 고객사 클러스터명).")
    cluster = str(cluster).strip()
    account = str(account).strip() if account and str(account).strip() else None

    key = (account or "", cluster)
    now = time.monotonic()
    hit = _cache.get(key)
    if hit and hit[0] > now:
        return hit[1]

    metadata = _fetch_metadata(cluster, account)
    if metadata is None:
        scope = f"account '{account}' 의 " if account else ""
        raise ClusterConnError(
            f"{scope}cluster '{cluster}' 를 찾을 수 없습니다. "
            "WMS 에 동일한 이름(알람 cluster 라벨)의 cluster 노드가 해당 계정으로 등록돼 있어야 합니다."
        )

    conn = _build_conn(metadata, cluster)
    _cache[key] = (now + _CACHE_TTL, conn)
    return conn


_BACKEND_HINT = {
    "k8s": "이 대상에는 Kubernetes 가 등록되지 않았습니다 (K8s 클러스터가 아닌 인프라일 수 있습니다).",
    "prometheus": "이 대상에 Prometheus 접속정보가 설정돼 있지 않습니다.",
    "loki": "이 대상에 Loki 접속정보가 설정돼 있지 않습니다.",
}


def require_backend(conn: dict, backend: str) -> dict:
    """conn 에서 k8s/prometheus/loki backend 를 꺼내되, 없으면 명확한 에러."""
    b = conn.get(backend)
    if not b:
        hint = _BACKEND_HINT.get(backend, f"{backend} 접속정보가 없습니다.")
        raise ClusterConnError(
            f"cluster '{conn.get('cluster')}': {hint} WMS 에서 등록/확인하세요."
        )
    return b
