# Channels and notifications

Cairn meets the owner where they already are: web/desktop UI, IM, mail, schedules and push notifications. These are entry and notification channels, not separate agents.

## Inbound channels

IM/mail/webhook routes live in `apps/server/src/routes-im.ts`, `routes-mail.ts`, `routes-schedule-webhook.ts` and related services. Every inbound message must be authenticated/validated at the boundary, normalized into product state, and then handed to the Coordinator or task system. Do not let channel-specific payload shapes leak deep into orchestration logic.

## Presence-aware outbound routing

`notification-router.ts` decides where a user-visible event should go based on presence and channel configuration. Use it for events such as needs-you, task completion/failure, approval requests and important errors. Do not bypass it with one-off direct sends unless the event is genuinely channel-specific.

Routing should prefer the active desktop/web surface when the owner is present and use IM/mail/push when away. Duplicate notifications are a product bug; if retries are needed, make them idempotent.

## Worker questions and approvals

`worker-question-forward.ts` carries worker questions toward the owner and returns answers to the waiting worker. A question is part of the worker/session state machine: unanswered, answered, expired or superseded. The UI should show the question where the work lives and, when presence routing requires it, forward a concise actionable copy to the owner.

## Schedules

Schedules are server-owned persistent state. A schedule wake should create or trigger exactly the work requested, even across server restarts. Missed/late behavior must be explicit; do not silently skip user-visible scheduled work.

## Copy and identity

Channel copy is user-facing product copy. Say what happened and what action is available. Automated messages should identify as Cairn/agent output where the channel requires it, and must not leak private repo paths, secrets or raw exception text.
