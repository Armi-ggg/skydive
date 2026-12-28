import test from 'node:test'
import assert from 'node:assert/strict'
import { planWithGoalCheck } from '../desktop/goal-check.mjs'
import { summarizeStateForSpeech } from '../desktop/tts.mjs'
import { Session, defaults } from '../src/session.mjs'
import { parseResult } from '../src/actions.mjs'

// Model and desktop are fixtures. Session owns all stop, retry and completion decisions.
const response = a => parseResult(JSON.stringify({ actions: [a] }))
const create = (host, onReview = (s, id) => s.review(id, true), policy = 'smart') => {
  const session = new Session({ focusToken: () => 42, ...host }, state => {
    if (state.phase === 'review') queueMicrotask(() => onReview(session, state.id))
  })
  session.config = { ...defaults, desktop: true, mode: 'vision', quick: false, countdown: false, askPolicy: policy }
  return session
}

test('只读问题可以在没有输入动作时回答', async () => {
  const session = create({
    async plan(task) {
      await task.observeAfterInput(async () => 'title-july', String)
      return response({ name: 'done', text: '当前标题是七月报表' })
    },
    perform() { assert.fail('只读问题不应执行输入') },
  })
  await session.submit('当前表格标题是什么？')
  assert.equal(session.state.phase, 'done')
  assert.match(session.state.text, /七月报表/)
})

for (const [goal, text] of [
  ['点击保存按钮', '已完成'],
  ['把这个文档保存一下', '已完成'],
  ['请把表格的标题改成八月报表', '已完成'],
  ['Could you save this file?', 'Done'],
  ['Haz clic en Guardar', 'Listo'],
  ['Clique em Salvar', 'Concluído'],
]) {
  test('reject an unsupported completion and keep it out of memory · ' + goal, async () => {
    const session = create({
      async plan(task) {
        await task.observeAfterInput(async () => 'sheet', String)
        return response({ name: 'done', text })
      },
      perform() { assert.fail('unexpected dispatch') },
    })
    await session.submit(goal)
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /尚未执行操作/)
    assert.deepEqual(session.memory, [])
  })
}

test('goal verification reaches the receipt without rewriting dispatched steps', async () => {
  const session = create({
    async plan(task, signal) {
      await task.observeAfterInput(async () => 'sheet-' + task.rounds, String)
      if (task.rounds === 1) return response({ name: 'click', x: 200, y: 400 })
      return planWithGoalCheck({
        task, signal, visibleState: { ocrRows: [['July selected']] },
        verifier: { name: 'Fixture', decide: async () => ({ choice: 'complete', probability: 0.99 }) },
        plan: signal => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      })
    },
    perform() {},
  })
  session.config.verifyGoal = true
  await session.submit('Choose July in this table')
  const { phase, progress } = session.state
  assert.equal(phase, 'done')
  assert.equal(progress.receipt.verification, 'verified')
  assert.equal(progress.counts.verified, 0)
  assert.equal(progress.counts.dispatched, 1)
})

test('a verified existing state needs no input and cannot verify a later task', async () => {
  let already = true
  const session = create({
    async plan(task, signal) {
      if (!already) return response({ name: 'done', text: 'OK' })
      return planWithGoalCheck({ task, signal, localCompletion: true })
    },
    perform() { assert.fail('unexpected dispatch') },
  })
  await session.submit('Choose July')
  assert.equal(session.state.progress.receipt.verification, 'verified')
  assert.equal(session.state.progress.receipt.mode, 'receipt')
  already = false
  await session.submit('Open settings?')
  assert.equal(session.state.progress.receipt.verification, 'unverified')
  assert.match(session.memory.at(-1).result, /未核实/)
  assert.equal(summarizeStateForSpeech(session.state, {lang: 'en'}), 'Check the result.')
})

for (const mode of ['dx', 'dy', 'keys']) {
  test('stop alternating inputs before dispatch and wait for explicit resume · ' + mode, async () => {
    let calls = 0
    let resumed = false
    const sent = []
    const session = create({
      async plan(task) {
        calls++
        await task.observeAfterInput(async () => resumed ? 'correct' : 'page-' + (sent.length % 2), String)
        if (resumed || calls > 8) return response({ name: 'done', text: 'Finished' })
        return response(mode === 'keys'
          ? { name: 'key', key: sent.length % 2 ? 'down' : 'up' }
          : { name: 'scroll', [mode]: sent.length % 2 ? 300 : -300 })
      },
      perform(a) { sent.push(a) },
    })
    await session.submit('Find July totals')
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.state.stall.status, 'pause')
    assert.equal(calls, 4)
    assert.equal(sent.length, 2)
    resumed = true
    await session.resume()
    assert.equal(session.state.phase, 'done')
    assert.equal(sent.length, 2)
  })
}
