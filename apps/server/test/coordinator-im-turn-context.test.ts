import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { enqueueChiefStep } from '../src/services/chief.js';
import { coordinatorTurnRow } from '../src/services/coordinator-inputs.js';
import { chiefTurnContext } from '../src/services/coordinator-steps.js';
import { foldMemoryIndexes } from '../src/services/memory.js';
import { AGENT_ID, H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { seedOwnerMessage } from './owner-message.js';

registerChiefHarness();

const RECALL_HEADING = '## 相关记忆（';
const SKILL_ROUTE_HEADING = '## 技能路由提示';

function imTurnContext(words: string) {
  const ownerMessageId = seedOwnerMessage(H.s.db, H.threadId, words);
  const id = enqueueChiefStep(H.s.svc, H.threadId, {
    prompt: `主人通过 weixin 私聊收到 ian 的消息。对方在等你回复，这不是后台事件：照平时一样处理，该建任务就建，该查就查，回复会发回同一个聊天。\n\n${words}`,
    trigger: 'wake',
    provenance: 'im:weixin:conn-1:chat-1',
    ownerMessageIds: [ownerMessageId],
    turnOrigin: 'woken',
  });
  const input = H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get()!;
  const thread = H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()!;
  return chiefTurnContext(
    toolDeps(),
    coordinatorTurnRow(input, thread, { status: 'claimed', claimedAt: input.createdAt }),
    thread,
    AGENT_ID,
  );
}

test('an owner message from IM recalls the stored memory a typed message would', () => {
  H.s.db
    .insert(agentMemory)
    .values({
      id: 'team:deploy-machine',
      content: 'ssh omarchy 是 ian 的 Linux 桌面（别用 IP/裸主机名）',
      title: 'deploy-machine',
      agentId: AGENT_ID,
      teamId: H.teamId,
      projectId: null,
      layer: 'searchable',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  foldMemoryIndexes(H.s.db);
  const context = imTurnContext('把新镜像推到 Linux 桌面部署');
  const recall = context.sections.find((section) => section.includes(RECALL_HEADING));
  expect(recall).toContain('omarchy');
});

test('an owner message from IM gets the skill route hint a typed message would', () => {
  const context = imTurnContext('明天早上9点提醒我交周报');
  const hint = context.sections.find((section) => section.includes(SKILL_ROUTE_HEADING));
  expect(hint).toContain('automations');
});
