import assert from 'node:assert/strict'
import test from 'node:test'
import { Session } from '../src/session.mjs'
import { emptySessionMemory, SESSION_MEMORY_TTL_MS } from '../src/session-memory.mjs'
import { pausedCheckpointNotice } from '../ui/composer-status.mjs'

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
  const session = new Session(host, (state) => {
    states.push(state)
    if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
  }, { roundsPerCheckpoint: 1 })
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

test('a paused checkpoint expires at its original deadline, including after restart', async (t) => {
  const store = makeMemoryStore()
  const plan = async () => [{ name: 'click', x: 200, y: 200 }]
  const original = makeSession({ store, plan })
  await original.session.submit('Open Settings')
  // Freeze time only after the click has settled, then save a fresh pause.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  original.session.update('paused', 'Pause before restart')
  assert.equal(original.session.state.checkpointPersisted, true)
  t.mock.timers.tick(SESSION_MEMORY_TTL_MS - 1000)
  const restored = makeSession({ plan })
  restored.session.setMemoryStore(store)
  t.mock.timers.tick(999)
  for (const { session } of [original, restored]) assert.equal(session.state.checkpointPersisted, true)
  t.mock.timers.tick(1)
  for (const { session, states } of [original, restored]) {
    assert.equal(session.state.phase, 'paused')
    assert.equal(states.at(-1).checkpointReason, 'expired')
    assert.equal(states.at(-1).checkpointPersisted, false)
  }
})

test('opting out reports failed deletion without publishing a successful clear', async () => {
  const store = makeMemoryStore()
  const { session, states } = makeSession({ store, plan: async () => [{ name: 'click', x: 200, y: 200 }] })
  await session.submit('Open Settings')
  store.clear = () => false
  assert.equal(session.setMemoryStore(null), false)
  assert.ok(store.state.checkpoint)
  assert.equal(states.some(s => s.checkpointReason === 'cleared'), false)
  assert.equal(states.at(-1).checkpointReason, 'clear_failed')
  assert.equal(pausedCheckpointNotice(session.state).kind, 'error')
})

test('Session distinguishes saved click-only, voice, typed, summary-attached, write-failed, cleared, and expired checkpoints', async () => {
  // 1. Eligible click-only task -> saved
  let clock = Date.now()
  const store = makeMemoryStore({ now: () => clock })
  const clickRun = makeSession({
    store,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  await clickRun.session.submit('Open Settings')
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
  await voiceRun.session.submit('Open Settings', { voice: true })
  assert.equal(voiceRun.session.state.phase, 'paused')
  assert.equal(voiceRun.session.state.checkpointPersisted, false)
  assert.equal(voiceRun.session.state.checkpointReason, 'voice')

  // 4. Task with typed text -> ineligible (typed)
  const typedStore = makeMemoryStore({ now: () => clock })
  const typedRun = makeSession({
    store: typedStore,
    plan: async () => [{ name: 'type', text: 'hello' }],
  })
  await typedRun.session.submit('Type greeting')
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
  await summaryRun.session.submit('Check summary task')
  assert.equal(summaryRun.session.state.phase, 'paused')
  assert.equal(summaryRun.session.state.checkpointPersisted, false)
  assert.equal(summaryRun.session.state.checkpointReason, 'summary')

  // 6. Write failure on eligible task -> write_failed
  const failingStore = makeMemoryStore({ failSave: true, now: () => clock })
  const failRun = makeSession({
    store: failingStore,
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
  })
  await failRun.session.submit('Open Settings')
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
  await clearRun.session.submit('Open Settings')
  assert.equal(clearRun.session.state.checkpointPersisted, true)
  assert.equal(clearRun.session.setMemoryStore(null, { publish: true }), true)
  assert.equal(clearRun.session.state.checkpointPersisted, false)
  assert.equal(clearRun.session.state.checkpointReason, 'cleared')
})
