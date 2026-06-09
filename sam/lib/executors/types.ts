import type {
  ExecuteOutcome,
  RollbackOutcome,
  RoutingRequest,
  SolutionType,
  Step,
} from "../schema";

/**
 * 롤백 실행 컨텍스트.
 * router가 WMS 입력 + DB 복원 정보를 합쳐서 만든다.
 */
export type RollbackContext = {
  alertId: number;
  alertLogId: number;
  targetHost: string | null;
  /** k8s {{NODE}} 치환용 노드 이름. DB(alert_logs.result)에서 복원. ssh는 미사용. */
  node: string | null;
  rollback: Step[];
};

/**
 * 해결책 타입별 실행기.
 *
 * 각 executor는 "실행 + 결과 영속화(alert_logs.result)"까지 스스로 책임진다.
 *  - ssh: 문제 노드에 직접 SSH 실행
 *  - k8s: k3s 마스터로 SSH + kubectl 실행
 */
export interface SolutionExecutor {
  readonly solutionType: SolutionType;
  execute(request: RoutingRequest): Promise<ExecuteOutcome>;
  rollback(context: RollbackContext): Promise<RollbackOutcome>;
}
