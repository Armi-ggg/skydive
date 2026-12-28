import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from '../src/session.mjs'
import { emptySessionMemory, SESSION_MEMORY_TTL_MS } from '../src/session-memory.mjs'
import { pausedCheckpointNotice } from '../ui/checkpoint-status.mjs'

function makeMemoryStore({ failSave = false, now = () => Date.now() } = {}) {
  let state = emptySessionMemory()
  return {
    get state() { return state },
    set failSave(v) { failSave = v },
    load() {
      if (state.checkpoint && now() - state.checkpoint.savedAt >= SESSION_MEMORY_TTL_MS) {
        return emptySessionMemory()
      }
      return structuredClone(state)
    },
    save(next) {
      if (failSave) return false
      state = structuredClone(next)
      return state
    },
    clear() {
      state = emptySessionMemory()
      return true
    },
  }
}

function makeSession({ store, plan, perform = async () => ({ ok: true }) } = {}) {
  let frames = 0
  const host = {
    canPersistMemory: () => true,
    focusToken: () => 'win-1',
    observe: async () => ({ frame: `f-${++frames}`, state: { frame: frames } }),
    plan: async (task) => {
      task.observe?.({ hash: `f-${++frames}` })
      return plan(task)
    },
    perform,
  }
  const states = []
  const session = new Session(host, (s) => states.push(s), { roundsPerCheckpoint: 1 })
  session.config = { ...session.config, mode: 'vision', desktop: true, countdown: false, fastClicks: true }
  if (store) session.setMemoryStore(store, { publish: false, restoreCheckpoint: false })
  return { session, host, states }
}

test('pausedCheckpointNotice maps every paused persistence state and hides otherwise', () => {
  assert.equal(pausedCheckpointNotice(null), null)
  assert.equal(pausedCheckpointNotice({ phase: 'running', checkpointPersisted: true }), null)
  assert.equal(pausedCheckpointNotice({ phase: 'paused' }), null)

  const saved = pausedCheckpointNotice({ phase: 'paused', checkpointPersisted: true, checkpointReason: 'saved' })
  assert.equal(saved.kind, 'saved')
  assert.match(saved.text, /24/)

  const writeFailed = pausedCheckpointNotice({ phase: 'paused', checkpointPersisted: false, checkpointReason: 'write_failed' })
  assert.equal(writeFailed.kind, 'error')
  assert.match(writeFailed.text, /保存失败/)

  for (const [reason, pattern] of [
    ['voice', /语音/],
    ['typed', /文本输入/],
    ['summary', /摘要/],
    ['expired', /过期/],
    ['cleared', /清除/],
    ['ineligible', /未保存/],
  ]) {
    const notice = pausedCheckpointNotice({ phase: 'paused', checkpointPersisted: false, checkpointReason: reason })
    assert.equal(notice.kind, 'warning', reason)
    assert.match(notice.text, pattern, reason)
  }
})

test('Session distinguishes saved click-only, voice, typed, summary-attached, write-failed, cleared, and expired checkpoints', async () => {
  // 1. Eligible click-only task -> saved
  let clock = Date.now()
  const store = makeMemoryStore({ now: () => clock })
  const clickRun = makeSession({
    store,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  const clickWork = clickRun.session.submit('Open Settings')
  // Approve the click if review is prompted
  await new Promise((r) => setTimeout(r, 10))
  if (clickRun.session.state.phase === 'review') clickRun.session.review(clickRun.session.state.id, true)
  await clickWork
  assert.equal(clickRun.session.state.phase, 'paused')
  assert.equal(clickRun.session.state.checkpointPersisted, true)
  assert.equal(clickRun.session.state.checkpointReason, 'saved')
  assert.equal(pausedCheckpointNotice(clickRun.session.state).kind, 'saved')

  // 2. Restart restore -> stays paused, reports checkpointPersisted: true, and expires at 24h
  const restored = makeSession({
    plan: async () => [{ name: 'done', text: 'OK' }],
  })
  assert.equal(restored.session.setMemoryStore(store, { publish: true, restoreCheckpoint: true }), true)
  assert.equal(restored.session.state.phase, 'paused')
  assert.equal(restored.session.state.restoredCheckpoint, true)
  assert.equal(restored.session.state.checkpointPersisted, true)
  assert.equal(restored.session.state.checkpointReason, 'saved')

  // Advance clock past 24h TTL and attempt resume -> must not run, reports expired
  clock += SESSION_MEMORY_TTL_MS + 1000
  await restored.session.resume()
  assert.equal(restored.session.state.phase, 'paused')
  assert.equal(restored.session.state.checkpointPersisted, false)
  assert.equal(restored.session.state.checkpointReason, 'expired')
  assert.equal(pausedCheckpointNotice(restored.session.state).kind, 'warning')

  // 3. Voice task -> ineligible (voice)
  clock = Date.now()
  const voiceStore = makeMemoryStore({ now: () => clock })
  const voiceRun = makeSession({
    store: voiceStore,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  const voiceWork = voiceRun.session.submit('Open Settings', { voice: true })
  await new Promise((r) => setTimeout(r, 10))
  if (voiceRun.session.state.phase === 'review') voiceRun.session.review(voiceRun.session.state.id, true)
  await voiceWork
  assert.equal(voiceRun.session.state.phase, 'paused')
  assert.equal(voiceRun.session.state.checkpointPersisted, false)
  assert.equal(voiceRun.session.state.checkpointReason, 'voice')

  // 4. Task with typed text -> ineligible (typed)
  const typedStore = makeMemoryStore({ now: () => clock })
  const typedRun = makeSession({
    store: typedStore,
    plan: async () => [{ name: 'type', text: 'hello' }],
  })
  const typedWork = typedRun.session.submit('Type greeting')
  await new Promise((r) => setTimeout(r, 10))
  if (typedRun.session.state.phase === 'review') typedRun.session.review(typedRun.session.state.id, true)
  await typedWork
  assert.equal(typedRun.session.state.phase, 'paused')
  assert.equal(typedRun.session.state.checkpointPersisted, false)
  assert.equal(typedRun.session.state.checkpointReason, 'typed')

  // 5. Task with attached summary -> ineligible (summary) even if detached later
  const summaryStore = makeMemoryStore({ now: () => clock })
  const summaryRun = makeSession({
    store: summaryStore,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  summaryRun.session.attachSummary({ read: () => ({ title: 'Note', body: 'Context' }), revoke: () => {} })
  const summaryWork = summaryRun.session.submit('Check summary task')
  await new Promise((r) => setTimeout(r, 10))
  if (summaryRun.session.state.phase === 'review') summaryRun.session.review(summaryRun.session.state.id, true)
  await summaryWork
  assert.equal(summaryRun.session.state.phase, 'paused')
  assert.equal(summaryRun.session.state.checkpointPersisted, false)
  assert.equal(summaryRun.session.state.checkpointReason, 'summary')

  // 6. Write failure on eligible task -> write_failed
  const failingStore = makeMemoryStore({ failSave: true, now: () => clock })
  const failRun = makeSession({
    store: failingStore,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  const failWork = failRun.session.submit('Open Settings')
  await new Promise((r) => setTimeout(r, 10))
  if (failRun.session.state.phase === 'review') failRun.session.review(failRun.session.state.id, true)
  await failWork
  assert.equal(failRun.session.state.phase, 'paused')
  assert.equal(failRun.session.state.checkpointPersisted, false)
  assert.equal(failRun.session.state.checkpointReason, 'write_failed')
  assert.equal(pausedCheckpointNotice(failRun.session.state).kind, 'error')

  // 7. Disabling memory store while paused -> cleared
  const clearStore = makeMemoryStore({ now: () => clock })
  const clearRun = makeSession({
    store: clearStore,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  const clearWork = clearRun.session.submit('Open Settings')
  await new Promise((r) => setTimeout(r, 10))
  if (clearRun.session.state.phase === 'review') clearRun.session.review(clearRun.session.state.id, true)
  await clearWork
  assert.equal(clearRun.session.state.checkpointPersisted, true)
  assert.equal(clearRun.session.setMemoryStore(null, { publish: true }), true)
  assert.equal(clearRun.session.state.checkpointPersisted, false)
  assert.equal(clearRun.session.state.checkpointReason, 'cleared')
})
