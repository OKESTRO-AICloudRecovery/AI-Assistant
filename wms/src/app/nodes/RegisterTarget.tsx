"use client";

import { useState } from "react";
import ClusterImport from "./ClusterImport";
import ClusterConnForm from "./ClusterConnForm";

// Step ① — 관측 대상(환경)을 인프라 유형으로 분기해 등록한다.
//   k8s   : 마스터 API 한 번 접속으로 노드·워크로드·접속정보를 한꺼번에 (ClusterImport)
//   infra : docker compose 등 — Prometheus/Loki 접속정보만 직접 등록 (ClusterConnForm create)
type Mode = "k8s" | "infra";

export default function RegisterTarget() {
  // 이미 선택된 유형을 한 번 더 누르면 접힌다(null) — 토글 동작.
  const [mode, setMode] = useState<Mode | null>("k8s");
  const [creating, setCreating] = useState(false);
  const toggle = (m: Mode) =>
    setMode((cur) => {
      const next = cur === m ? null : m;
      if (next !== "infra") setCreating(false); // infra 를 벗어나면 등록 폼도 닫는다
      return next;
    });

  return (
    <div className="register-target">
      <div className="register-target__choice" role="group" aria-label="등록 유형 선택">
        <button
          type="button"
          aria-pressed={mode === "k8s"}
          className={`register-target__opt${mode === "k8s" ? " register-target__opt--on" : ""}`}
          onClick={() => toggle("k8s")}
        >
          <strong>Kubernetes 클러스터</strong>
          <span>마스터 API 한 번 접속으로 워커 노드·워크로드·접속정보를 한꺼번에 등록</span>
        </button>
        <button
          type="button"
          aria-pressed={mode === "infra"}
          className={`register-target__opt${mode === "infra" ? " register-target__opt--on" : ""}`}
          onClick={() => toggle("infra")}
        >
          <strong>클러스터가 아닌 인프라</strong>
          <span>docker compose 등 — Prometheus/Loki 접속정보만 직접 등록</span>
        </button>
      </div>

      {mode === "k8s" ? (
        <ClusterImport />
      ) : mode === "infra" ? (
        <div className="cluster-import cluster-import--collapsed">
          <div>
            <h3 className="cluster-import__title">클러스터가 아닌 인프라 등록</h3>
            <p className="cluster-import__sub">
              관측 대상(환경)을 만들고 Prometheus/Loki 접속정보를 넣습니다. 그 다음 아래{" "}
              <strong>③ 노드 직접 추가</strong>에서 host/컨테이너를 등록하세요.
            </p>
          </div>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => setCreating((v) => !v)}
          >
            {creating ? "등록 폼 닫기" : "관측 대상 직접 등록"}
          </button>
        </div>
      ) : null}

      {mode === "infra" && creating && (
        <ClusterConnForm mode="create" onClose={() => setCreating(false)} />
      )}
    </div>
  );
}
