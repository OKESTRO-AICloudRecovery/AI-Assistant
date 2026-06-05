import { z } from "zod";

/**
 * 해결책(solution) 타입.
 *
 * 현재는 ssh / k8s 두 가지지만, SRM의 라우팅 레지스트리에 항목을 추가하는 것만으로
 * 새 타입을 확장할 수 있도록 enum + 상수 배열로 관리한다.
 *
 * AAM은 이 중 "ssh" 타입만 직접 실행한다. (k8s는 SRM이 k3s 마스터로 위임)
 */
export const SOLUTION_TYPES = ["ssh", "k8s"] as const;
export const SolutionTypeSchema = z.enum(SOLUTION_TYPES);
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

export const ExecuteRequestSchema = z.object({
  alertId: z.coerce.number().int().positive(),
  alertLogId: z.coerce.number().int().positive().optional(),

  decision: z.literal("approved"),

  /**
   * 해결책 타입. SRM이 라우팅하므로 AAM에 도달하는 요청은 기본적으로 "ssh".
   * 명시되지 않으면 ssh로 간주한다.
   */
  solutionType: SolutionTypeSchema.optional().default("ssh"),

  approvedBy: z.string().min(1).default("system"),
  approvedAt: z.string().min(1),

  /**
   * 기존 문서 기준:
   * instance: "100.90.177.14:9100"
   *
   * AAM은 여기서 host 부분만 추출해서 SSH 접속한다.
   */
  instance: z.string().min(1),

  /**
   * 나중에 n8n에서 명시적으로 host를 보내고 싶을 때를 대비한 선택 필드
   */
  targetHost: z.string().optional(),

  plan: PlanSchema,
});

/**
 * SRM → AAM 롤백 위임 요청.
 *
 * WMS는 {alertId, alertLogId, rollback}만 보내고, host 정보는 SRM이
 * alert_logs.result에서 복원해 targetHost로 채워서 전달한다.
 */
export const RollbackRequestSchema = z
  .object({
    alertId: z.coerce.number().int().positive(),
    alertLogId: z.coerce.number().int().positive(),

    solutionType: SolutionTypeSchema.optional().default("ssh"),

    instance: z.string().optional(),
    targetHost: z.string().optional(),

    rollback: z.array(StepSchema).min(1),
  })
  .refine((value) => Boolean(value.instance || value.targetHost), {
    message: "Either instance or targetHost is required",
    path: ["targetHost"],
  });

export type Step = z.infer<typeof StepSchema>;
export type Plan = z.infer<typeof PlanSchema>;
export type ExecuteRequest = z.infer<typeof ExecuteRequestSchema>;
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

export type ExecutionResult = {
  version: string;
  alertId: number;
  alertLogId?: number;
  decision: "approved";
  solutionType: SolutionType;
  approvedBy: string;
  approvedAt: string;
  instance: string;
  targetHost: string;
  dryRun: boolean;
  overallStatus: OverallStatus;
  precheckResults: StepExecutionResult[];
  actionResults: StepExecutionResult[];
  rollbackResults: StepExecutionResult[];
  startedAt: string;
  finishedAt: string;
};

export type RollbackOverallStatus = "ROLLBACK_SUCCEEDED" | "ROLLBACK_FAILED";

export type RollbackResult = {
  alertId: number;
  alertLogId: number;
  solutionType: SolutionType;
  targetHost: string;
  dryRun: boolean;
  overallStatus: RollbackOverallStatus;
  rollbackResults: StepExecutionResult[];
  startedAt: string;
  finishedAt: string;
};

export type ExecuteOutput = {
  result: {
    overallStatus: OverallStatus;
    precheckResults: StepExecutionResult[];
    actionResults: StepExecutionResult[];
    rollbackResults: StepExecutionResult[];
  };
};
