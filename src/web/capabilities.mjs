function operation(id, label, available, reason = null) {
  return {id, label, available: available === true, reason: available === true ? null : reason};
}

export function workspaceCapabilities({
  nativeHermes = true,
  dispatchEnabled = false,
  projectAvailable = true,
  now = () => new Date(),
} = {}) {
  const activeMode = nativeHermes ? 'native_chat' : 'legacy_pipeline';
  return {
    protocolVersion: 1,
    generatedAt: new Date(now()).toISOString(),
    activeMode,
    modes: [
      {
        id: 'native_chat',
        label: '原生 Hermes 对话',
        active: activeMode === 'native_chat',
        available: true,
        operations: [
          operation('message', '提交消息并沿原有会话继续', true),
          operation('respond', '回答澄清或权限请求', true),
          operation('stop', '停止当前原生回合', true),
          operation('workspace', '选择并核对普通工作目录', true),
          operation(
            'dispatch',
            '通过原生 AGIS 工具派发 Agent 任务',
            dispatchEnabled,
            'native_dispatch_not_enabled',
          ),
        ],
        limitations: [
          '原生回合完成状态不等同于独立验收。',
          'Hermes 的内部模型调用与费用由外部会话管理，AGIS 显示为未知。',
          'Hermes 直接使用其他工具的行为不自动归入 AGIS 调用链。',
        ],
      },
      {
        id: 'legacy_pipeline',
        label: '旧规划执行管线',
        active: activeMode === 'legacy_pipeline',
        available: activeMode === 'legacy_pipeline',
        operations: [
          operation('message', '由主控规划并汇总', activeMode === 'legacy_pipeline', 'server_runs_native_chat'),
          operation('dispatch', '派发结构化执行任务', activeMode === 'legacy_pipeline', 'server_runs_native_chat'),
          operation('independent_verification', '独立验收任务结果', activeMode === 'legacy_pipeline', 'server_runs_native_chat'),
          operation('learning', '任务结束后生成候选经验', activeMode === 'legacy_pipeline', 'server_runs_native_chat'),
        ],
        limitations: [
          '旧管线保留用于兼容与命令行，不代替当前原生 Hermes 会话。',
          '任务执行成功不等同于独立验收通过。',
        ],
      },
      {
        id: 'project_goal',
        label: '项目与目标',
        active: false,
        available: projectAvailable === true,
        operations: [
          operation('plan', '生成可审核的阶段计划', projectAvailable, 'projects_unavailable'),
          operation('approve', '冻结规则、范围、预算与验收', projectAvailable, 'projects_unavailable'),
          operation('run', '串行执行获批阶段', projectAvailable, 'projects_unavailable'),
          operation('verify', '阶段及最终独立验收', projectAvailable, 'projects_unavailable'),
          operation('preview', '只读预览已验收成果', projectAvailable, 'projects_unavailable'),
          operation('adopt', '确认版本后采用成果', projectAvailable, 'projects_unavailable'),
        ],
        limitations: [
          '交付签发保存在项目目标记录中，需由用户明确确认后采用。',
          '采用记录与原生 Hermes 回合是不同结构状态，未显式关联时不合并。',
        ],
      },
    ],
    readonly: {
      discovery: {
        scanReadsExistingRecords: true,
        modelCallsOnScan: 0,
        autoDispatch: false,
        submitRequiresExplicitPreviewAndConfirmation: true,
      },
      learning: {
        filesReadOnly: true,
        modelCallsOnRead: 0,
        autoDispatch: false,
        restoreRequiresExplicitConfirmation: true,
        candidateIsNotVerified: true,
      },
    },
    statusLayers: [
      {id: 'native_round', label: 'Hermes 回合', meaning: '原生会话是否完成、失败、等待或中断。'},
      {id: 'dispatch', label: '派发批次', meaning: 'AGIS 是否记录原生工具派发及批次状态。'},
      {id: 'agent_execution', label: 'Agent 执行', meaning: '被派发任务的结构化执行状态。'},
      {id: 'verification', label: '独立验收', meaning: '主机和独立验收记录是否签发通过。'},
      {id: 'adoption', label: '成果采用', meaning: '用户确认后是否已有采用事务回执。'},
    ],
  };
}
