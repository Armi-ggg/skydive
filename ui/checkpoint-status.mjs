// Pure renderer helper for paused checkpoint restart-survival messaging (#491 P1).

export function pausedCheckpointNotice(state, translate = (text) => text) {
  if (!state || state.phase !== 'paused') return null
  if (typeof state.checkpointPersisted !== 'boolean') return null
  if (state.checkpointPersisted) {
    return {
      kind: 'saved',
      text: translate('已保存检查点，24 小时内重启可恢复'),
    }
  }
  switch (state.checkpointReason) {
    case 'write_failed':
      return {
        kind: 'error',
        text: translate('检查点保存失败，退出后将丢失'),
      }
    case 'expired':
      return {
        kind: 'warning',
        text: translate('已保存的检查点已过期或失效，退出后不会恢复'),
      }
    case 'cleared':
      return {
        kind: 'warning',
        text: translate('检查点已清除，退出后将丢失'),
      }
    case 'voice':
      return {
        kind: 'warning',
        text: translate('语音任务不会保存检查点，退出后将丢失'),
      }
    case 'typed':
      return {
        kind: 'warning',
        text: translate('含文本输入的任务不会保存检查点，退出后将丢失'),
      }
    case 'summary':
      return {
        kind: 'warning',
        text: translate('附加摘要的任务不会保存检查点，退出后将丢失'),
      }
    default:
      return {
        kind: 'warning',
        text: translate('此暂停任务未保存检查点，退出后将丢失'),
      }
  }
}
