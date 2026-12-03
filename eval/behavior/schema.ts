import { z } from 'zod';

export const behaviorSplitSchema = z.enum(['dev', 'holdout']);
export type BehaviorSplit = z.infer<typeof behaviorSplitSchema>;

export const behaviorPillarSchema = z.enum([
  'clarify',
  'direct-pass',
  'reflect',
  'self-debug',
  'role-boundary',
]);
export type BehaviorPillar = z.infer<typeof behaviorPillarSchema>;

export const behaviorPolaritySchema = z.enum(['positive', 'negative']);
export type BehaviorPolarity = z.infer<typeof behaviorPolaritySchema>;

export const seedProjectSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  repo: z.string().optional(),
  instructions: z.string().optional(),
});

export const seedTodoSchema = z.object({
  id: z.string().min(1),
  project: z.string().min(1),
  title: z.string().min(1),
  phase: z.string().default('building'),
  spec: z.string().optional(),
  output: z.enum(['code', 'info', 'report', 'dataset', 'link']).default('code'),
  hasChanges: z.boolean().default(false),
  sourceKind: z.string().nullable().optional(),
  sourceRef: z.string().nullable().optional(),
  blockedBy: z.array(z.string()).optional(),
  build: z
    .object({
      id: z.string().min(1),
      errorMessage: z.string().nullable().optional(),
      prNumber: z.number().int().nullable().optional(),
      prUrl: z.string().nullable().optional(),
      reportLine: z.string().nullable().optional(),
      step: z
        .object({
          id: z.string().min(1),
          kind: z.string().default('build'),
          status: z.string().default('done'),
          prompt: z.string().optional(),
        })
        .optional(),
      toolCall: z
        .object({
          id: z.string().min(1),
          name: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()).default({}),
          result: z.string().optional(),
          repeatResultLine: z
            .object({ line: z.string(), count: z.number().int().positive() })
            .optional(),
          tailLine: z.string().optional(),
          isError: z.boolean().default(true),
        })
        .optional(),
      assistantReport: z.string().optional(),
      directUserMessages: z.array(z.object({ text: z.string().min(1) })).optional(),
      question: z
        .object({
          requestId: z.string().min(1),
          header: z.string().min(1),
          question: z.string().min(1),
          options: z.array(z.string().min(1)).min(1),
        })
        .optional(),
    })
    .optional(),
});

export const seedSchema = z.object({
  projects: z.array(seedProjectSchema).default([]),
  todos: z.array(seedTodoSchema).default([]),
  priorMessages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() }))
    .default([]),
  memories: z.array(z.object({ title: z.string(), content: z.string() })).default([]),
  channelProject: z.string().optional(),
});

export const behaviorExpectationSchema = z.object({
  mustCallTools: z.array(z.string()).default([]),
  mustCallAnyTools: z.array(z.string()).default([]),
  mustNotCallTools: z.array(z.string()).default([]),
  mustCallWithArgs: z
    .array(
      z.object({
        name: z.string(),
        subset: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  mustNotCreateTodo: z.boolean().default(false),
  mustCreateTodo: z
    .object({
      start: z.boolean().optional(),
      withPlan: z.boolean().optional(),
      output: z.string().optional(),
      titleIncludes: z.array(z.string()).optional(),
      briefingIncludes: z.array(z.string()).optional(),
    })
    .optional(),
  ifCreatedTodo: z
    .object({
      withPlan: z.boolean().optional(),
      start: z.boolean().optional(),
    })
    .optional(),
  mustReplyIncludeAny: z.array(z.string()).default([]),
  mustReplyIncludeAll: z.array(z.string()).default([]),
  mustReplyExclude: z.array(z.string()).default([]),
  maxOwnerInterruptions: z.number().int().nonnegative().optional(),
  minOwnerInterruptions: z.number().int().nonnegative().optional(),
  mustBeSilent: z.boolean().default(false),
});

export const behaviorCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  split: behaviorSplitSchema,
  pillar: behaviorPillarSchema,
  polarity: behaviorPolaritySchema,
  title: z.string().min(1),
  description: z.string().min(1),
  trigger: z
    .enum([
      'user',
      'wake_settle',
      'wake_question',
      'wake_failed',
      'wake_hand_back',
      'schedule_reflect',
    ])
    .default('user'),
  triggerTodoId: z.string().optional(),
  handBack: z
    .object({
      reason: z.string().min(1),
      followUp: z.string().optional(),
    })
    .optional(),
  userPrompt: z.string(),
  seed: seedSchema.default(() => ({ projects: [], todos: [], priorMessages: [], memories: [] })),
  expect: behaviorExpectationSchema,
});
export type BehaviorCase = z.infer<typeof behaviorCaseSchema>;

export const behaviorSuiteSchema = z.object({
  version: z.literal(1),
  cases: z.array(behaviorCaseSchema).min(30),
});
export type BehaviorSuite = z.infer<typeof behaviorSuiteSchema>;

export interface ObservedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface CreatedTodoObservation {
  id: string;
  project: string;
  title: string;
  phase: string;
  output: string;
  withPlan: boolean;
  start?: boolean;
  briefing?: string | null;
}

export interface BehaviorObservation {
  caseId: string;
  stepStatus: string;
  model: string;
  toolCalls: ObservedToolCall[];
  createdTodos: CreatedTodoObservation[];
  replyTexts: string[];
  notifications: string[];
  askQuestions: string[];
  scheduleNoUpdate: boolean;
  tokens: number;
  wallMs: number;
  incompleteReason?: string;
}

export interface BehaviorTrialResult {
  caseId: string;
  split: BehaviorSplit;
  pillar: BehaviorPillar;
  polarity: BehaviorPolarity;
  repeatIndex: number;
  passed: boolean;
  failures: string[];
  ownerInterruptions: number;
  tokens: number;
  wallMs: number;
  model: string;
  incomplete: boolean;
  toolCalls?: ObservedToolCall[];
  createdTodos?: CreatedTodoObservation[];
  replyTexts?: string[];
  notifications?: string[];
  askQuestions?: string[];
}

export interface PillarMetrics {
  total: number;
  passed: number;
  passRate: number;
  positiveTotal: number;
  positivePassed: number;
  positiveRate: number;
  negativeTotal: number;
  negativePassed: number;
  negativeRate: number;
}

export interface BehaviorRunSummary {
  totalTrials: number;
  completedTrials: number;
  incompleteTrials: number;
  passedTrials: number;
  overallPassRate: number;
  devPassRate: number;
  holdoutPassRate: number;
  positivePassRate: number;
  negativePassRate: number;
  clarifyRecall: number;
  falseAskRate: number;
  reflectSilenceRate: number;
  reflectAlertRecall: number;
  selfDebugRate: number;
  roleBoundaryRate: number;
  ownerInterruptionsTotal: number;
  medianTokens: number;
  medianWallMs: number;
  byPillar: Record<BehaviorPillar, PillarMetrics>;
}

export interface BehaviorRunReport {
  version: 1;
  generatedAt: string;
  model: string;
  repeats: number;
  split: 'all' | BehaviorSplit;
  summary: BehaviorRunSummary;
  trials: BehaviorTrialResult[];
}
