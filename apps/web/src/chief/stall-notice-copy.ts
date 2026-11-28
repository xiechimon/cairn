import type { StallNoticeReason } from '@cairn/shared';

export const STALL_NOTICE_KEYS: Record<StallNoticeReason, string> = {
  permission_wait_chief: '正在等待你确认一个问题或审批操作，尚未收到回复。',
  permission_wait_worker: '任务正在等待你的确认或权限授权，尚未收到回复。',
  local_merge_stalled: '本地合并步骤长时间无新进展，未自动重启，请检查是否卡在本地冲突或终端确认。',
  missing_tools_requeued: '检测到 Cairn 宿主工具未挂载，已停止旧会话并新建会话重试一次。',
  missing_tools_requeued_missing:
    '检测到 Cairn 宿主工具未挂载，已停止旧会话并新建会话重试一次。（还缺：{missing}）',
  missing_tools_terminal:
    '重新发起会话后 Cairn 宿主工具仍未挂载，已停止当前运行，请检查运行器或 MCP 配置。',
  missing_tools_terminal_missing:
    '重新发起会话后 Cairn 宿主工具仍未挂载，已停止当前运行，请检查运行器或 MCP 配置。（还缺：{missing}）',
  dead_turn_requeued: '原运行器已失联且心跳中断，已自动重新排队继续执行。',
  dead_turn_requeued_missing:
    '原运行器已失联且心跳中断，已自动重新排队继续执行。（还缺：{missing}）',
  dead_turn_terminal: '重派后的运行器再次失联中断，已结束本轮避免循环，请检查执行机状态。',
  dead_turn_terminal_missing:
    '重派后的运行器再次失联中断，已结束本轮避免循环，请检查执行机状态。（还缺：{missing}）',
  silent_turn_requeued_chief: '对话已有一段时间无新工具调用或输出，已自动停止旧回合并重启本轮。',
  silent_turn_requeued_worker:
    '步骤已有一段时间无新工具调用或输出，已自动停止旧会话并新建会话重试一次。',
  silent_turn_requeued_worker_missing:
    '步骤已有一段时间无新工具调用或输出，已自动停止旧会话并新建会话重试一次。（还缺：{missing}）',
  silent_turn_terminal: '自动重启后本轮仍无新进展，未继续重启，请查看当前执行状态。',
  silent_turn_terminal_missing:
    '自动重启后本轮仍无新进展，未继续重启，请查看当前执行状态。（还缺：{missing}）',
  quota_parked_worker:
    '模型 {provider} 额度或限流持续重试超过 60 秒且无可用备用模型，已挂起等待恢复。',
  quota_parked_chief:
    '模型 {provider} 额度或限流持续重试超过 60 秒且无可用备用模型，已暂停等待恢复。',
  model_fallback_quota:
    '已换备用模型：{from} 额度用完，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  model_fallback_model_unavailable:
    '已换备用模型：{from} 模型不可用，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  model_fallback_auth:
    '已换备用模型：{from} 认证失败，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  model_fallback_capacity:
    '已换备用模型：{from} 限流，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  model_fallback_provider_outage:
    '已换备用模型：{from} 服务暂时不可用，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  model_fallback_network:
    '已换备用模型：{from} 网络连接失败，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
  route_switch_missing_key: '已换备用模型：{from}（未配置密钥），改用 {to} 运行。',
  route_switch_provider_unavailable: '已换备用模型：{from}（服务商不可用），改用 {to} 运行。',
};
