// Pure composer state separation: keeps transient voice status and partial ASR
// transcripts out of #prompt.placeholder / #prompt.value so user drafts and UI
// status are always machine-separable.

export function computeComposerState({
  globalPttState = 'idle',
  pttState = 'idle',
  micOn = false,
  voiceReady = false,
  ttsSpeaking = false,
  active = false,
  paused = false,
  desktop = false,
  mode = 'local',
  guide = false,
  native = false,
  en = false,
  retryHint = '',
  partialTranscript = '',
  draftValue = '',
} = {}) {
  const hasDraft = typeof draftValue === 'string' && draftValue.length > 0

  let status = 'idle'
  if (globalPttState === 'holding') status = 'global-ptt'
  else if (globalPttState === 'starting') status = 'preparing'
  else if (globalPttState === 'committing' || pttState === 'committing') status = 'committing'
  else if (pttState === 'holding') status = 'ptt'
  else if (pttState === 'arming' || (micOn && !voiceReady)) status = 'preparing'
  else if (micOn) status = 'listening'
  else if (ttsSpeaking) status = 'speaking'
  else if (active && paused) status = 'paused'
  else if (active) status = 'active'

  // #prompt.placeholder carries only static composer input hints, never
  // ephemeral voice status strings, retry hints, or partial ASR transcripts.
  const placeholderKey = active
    ? paused
      ? '询问进度或原因…'
      : '输入新的指令以调整…'
    : desktop && mode === 'local' && guide
      ? '试试“圈出 500,500 中心”'
      : native
        ? '说出或输入你想做的事…'
        : en
          ? 'Type a command…'
          : '输入你想做的事…'

  let liveKind = ''
  let liveTextKey = ''
  let liveTextRaw = ''
  if (typeof partialTranscript === 'string' && partialTranscript.length > 0) {
    liveKind = 'partial'
    liveTextRaw = partialTranscript
  } else if (typeof retryHint === 'string' && retryHint.length > 0) {
    liveKind = 'hint'
    liveTextRaw = retryHint
  } else if (globalPttState === 'holding') {
    liveKind = 'status'
    liveTextKey = '全局按住说话中…'
  } else if (globalPttState === 'committing' || pttState === 'committing') {
    liveKind = 'status'
    liveTextKey = '处理语音…'
  } else if (pttState === 'holding') {
    liveKind = 'status'
    liveTextKey = '按住说话中…'
  } else if (pttState === 'arming' || globalPttState === 'starting' || (micOn && !voiceReady)) {
    liveKind = 'status'
    liveTextKey = '正在准备语音…'
  } else if (micOn) {
    liveKind = 'status'
    liveTextKey = '正在聆听…'
  }

  return {
    status,
    hasDraft,
    placeholderKey,
    liveKind,
    liveTextKey,
    liveTextRaw,
  }
}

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
    case 'clear_failed':
      return { kind: 'error', text: translate('未能清除检查点，请检查本地存储权限') }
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
