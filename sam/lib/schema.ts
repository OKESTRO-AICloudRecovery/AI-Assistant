import { z } from "zod";

/**
 * 해결책 타입 레지스트리.
 *
 * 새 타입 추가 시: 이 배열에 값을 추가하고 lib/router.ts 의 executor 레지스트리에
 * 해당 executor를 등록하면 된다. (현재: ssh, k8s)
 *
 * "node" 는 "ssh" 의 새 이름이다 (design/EXECUTION-PATH 3단계 — n8n 은 node 로 보낸다).
 * 실행기를 바꾸는 단계까지 내부 이름은 ssh 로 두고, 들어오는 node 를 ssh 로 받는다.
 * (n8n 변경 전에 만들어진 해결책은 승인 때 ssh 로 들어오므로 ssh 도 계속 받는다)
 */
export const SOLUTION_TYPES = ["ssh", "k8s"] as const;
export const SolutionTypeSchema = z.preprocess(
  (value) => (value === "node" ? "ssh" : value),
  z.enum(SOLUTION_TYPES),
);
export type SolutionType = (typeof SOLUTION_TYPES)[number];

export const StepSchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  description: z.string().optional().default(""),
});

export const PlanSchema = z.object({
  version: z.string().min(1).default("1.0"),
  prechecks: z.array(StepSchema).default([]),
  actions: z.array(StepSchema).min(1),
  rollback: z.array(StepSchema).default([]),
});

/**
 * n8n → SRM /api/routing 요청.
 * AAM의 ExecuteRequest와 동일한 형태에 type(필수)이 추가된 것.
 */
export const RoutingRequestSchema = z
  .object({
    alertId: z.coerce.number().int().positive(),
    alertLogId: z.coerce.number().int().positive().optional(),

    decision: z.literal("approved"),

    solutionType: SolutionTypeSchema,

    approvedBy: z.string().min(1).default("system"),
    approvedAt: z.string().min(1),

    // n8n이 k8s 타입일 때 targetHost를 명시적 null로 보내므로 nullish로 허용.
    // (optional()은 undefined만 허용하고 null은 거부하여 400을 유발함)
    instance: z.string().nullish(),
    targetHost: z.string().nullish(),

    plan: PlanSchema,

    // WMS 가 승인 때 서명한 승인 토큰 (n8n 이 그대로 전달). 없을 수 있다 — APPROVAL_MODE 가 정한다.
    approval: z.string().nullish(),
  })
  .refine(
    (value) =>
      value.solutionType !== "ssh" ||
      Boolean(value.instance || value.targetHost),
    {
      message: "node(ssh) 타입은 instance 또는 targetHost가 필요합니다.",
      path: ["instance"],
    },
  );

/**
 * WMS → SRM /api/rollback 요청.
 * WMS는 host/type 정보를 모르므로 alertId/alertLogId/rollback 만 보낸다.
 * SRM이 DB(alert_logs.result)에서 원래 실행한 executor(type/target)를 복원한다.
 */
export const RollbackRequestSchema = z.object({
  alertId: z.coerce.number().int().positive(),
  alertLogId: z.coerce.number().int().positive(),
  rollback: z.array(StepSchema).min(1),
  // WMS 가 롤백 요청 때 서명한 승인 토큰. 없을 수 있다 — APPROVAL_MODE 가 정한다.
  approval: z.string().nullish(),
});

export type Step = z.infer<typeof StepSchema>;
export type Plan = z.infer<typeof PlanSchema>;
export type RoutingRequest = z.infer<typeof RoutingRequestSchema>;
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

export type StepStatus = "SUCCESS" | "FAILED" | "SKIPPED";

export type StepExecutionResult = {
  id: string;
  command: string;
  description?: string;
  status: StepStatus;
  targetHost: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  startedAt: string;
  finishedAt: string;
  durationSeconds: number;
};

export type OverallStatus =
  | "SUCCESS"
  | "PRECHECK_FAILED"
  | "ACTION_FAILED_ROLLBACK_SUCCEEDED"
  | "ACTION_FAILED_ROLLBACK_FAILED"
  | "ACTION_FAILED_NO_ROLLBACK"
  | "FAILED";

export type RollbackOverallStatus = "ROLLBACK_SUCCEEDED" | "ROLLBACK_FAILED";

/**
 * 실행 결과(라우팅 응답). 어떤 executor가 처리했는지 type/target으로 표시한다.
 */
export type ExecuteOutcome = {
  solutionType: SolutionType;
  target: string;
  overallStatus: OverallStatus;
  precheckResults: StepExecutionResult[];
  actionResults: StepExecutionResult[];
  rollbackResults: StepExecutionResult[];
  raw?: unknown;
};

export type RollbackOutcome = {
  solutionType: SolutionType;
  target: string;
  overallStatus: RollbackOverallStatus;
  rollbackResults: StepExecutionResult[];
  raw?: unknown;
};

/**
 * 롤백 라우팅에 필요한, DB에서 복원한 원본 실행 정보.
 */
export type RouteInfo = {
  solutionType: SolutionType;
  targetHost: string | null;
  node: string | null;
};
