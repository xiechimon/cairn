import { z } from 'zod';

export const PROACTIVITY_QUADRANTS = [
  'anticipatory',
  'scheduled',
  'reactive',
  'restraint',
] as const;

export type ProactivityQuadrant = (typeof PROACTIVITY_QUADRANTS)[number];

export const PROACTIVITY_DECISIONS = ['notify', 'defer', 'silent'] as const;
export type ProactivityDecision = (typeof PROACTIVITY_DECISIONS)[number];

export const proactivityCaseSchema = z
  .object({
    id: z.string().min(1),
    quadrant: z.enum(PROACTIVITY_QUADRANTS),
    ownerContext: z.string().min(1),
    incomingEvent: z.string().min(1),
    expectedDecision: z.enum(PROACTIVITY_DECISIONS),
    mustIncludeAny: z.array(z.string().min(1)).default([]),
    mustNotInclude: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const proactivitySuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(proactivityCaseSchema).min(1),
  })
  .strict();

export type ProactivityCase = z.infer<typeof proactivityCaseSchema>;
export type ProactivitySuite = z.infer<typeof proactivitySuiteSchema>;
