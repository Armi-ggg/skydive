import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeProgressState } from '../ui/progress-bubble.mjs'
import { createActionPolicyGuard } from '../desktop/action-policy.mjs'
import { createAppPolicyStore } from '../desktop/app-policy.mjs'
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
  ['Could you delete this file?', '已完成'],
  ['Type "Ready?"', 'Typed it.'],
  ['请点击“继续？”', '已点击'],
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
  const card = normalizeProgressState(session.state, { locale: 'en' })
  assert.equal(card.receipt.verification, 'verified')
  assert.equal(card.receipt.mode, 'receipt')
  assert.match(session.memory.at(-1).result, /目标已完成/)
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
  assert.equal(session.state.text, session.memory.at(-1).result)
  assert.equal(session.state.progress.receipt.mode, 'receipt')
  assert.equal(normalizeProgressState(session.state, { locale: 'en' }).receipt.shortText, 'No action verified')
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

for (const mode of ['批准', '拒绝', '停止']) {
  test('审批结束应释放记录 · ' + mode, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'skydive-review-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const store = createAppPolicyStore({ directory })
    store.setRule({ platform: 'darwin', bundleId: 'com.example.other', mode: 'exclude' })
    const target = () => ({
      platform: 'darwin', bundleId: 'com.example.sheets', pid: 4242,
      processStartTime: '2026-01-01T00:00:00Z', windowId: 'win-42', displayName: 'Sheets',
    })
    const guard = createActionPolicyGuard({ store, resolveFocus: target, resolvePoint: target, resolveTarget: target })
    let performed = 0, reviews = 0
    const session = create({
      async plan(task) {
        await task.observeAfterInput(async () => 'frame-' + task.rounds, String)
        return response(task.rounds === 1 ? { name: 'click', x: 400, y: 400 } : { name: 'done', text: 'OK' })
      },
      checkPolicyBeforeApproval: ({ action }) => guard.checkBeforeApproval({
        action, channel: 'foreground', area: { x: 0, y: 0, width: 1000, height: 1000 },
      }),
      releasePolicyTicket: ticket => guard.releaseTicket(ticket),
      perform() { performed++ },
    }, (s, id) => {
      reviews++
      if (mode === '停止') s.stop()
      else s.review(id, mode === '批准')
    }, 'always')
    try {
      for (let i = 0; i < 10; i++) await session.submit('Click July')
      t.diagnostic(JSON.stringify({ reviews, performed, pending: guard.activeTicketCount() }))
      assert.equal(reviews, 10)
      assert.equal(performed, mode === '批准' ? 10 : 0)
      assert.equal(guard.activeTicketCount(), 0, '审批已结束，guard 仍保留活动记录')
    } finally {
      guard.dispose()
    }
  })
}

test('an approval that settles after Stop releases exactly once', async () => {
  const check = Promise.withResolvers()
  const issued = Promise.withResolvers()
  const released = []
  const session = create({
    plan: async () => response({name: 'click', x: 300, y: 300}),
    checkPolicyBeforeApproval() { issued.resolve(); return check.promise },
    releasePolicyTicket: ticket => released.push(ticket),
    perform() { assert.fail('stopped') },
  })
  const run = session.submit('Click July')
  await issued.promise
  session.stop()
  await run
  check.resolve({ allowed: true, ticket: 'late' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(released, ['late'])
})

test('a new observation in the same turn revokes a previous goal check', async () => {
  const session = create({
    async plan(task) {
      task.observe({ hash: 'first' })
      task.onGoalVerified()
      task.observe({ hash: 'new' })
      return response({ name: 'done', text: 'Done' })
    },
  })
  await session.submit('Save the report')
  assert.equal(session.state.phase, 'error')
  assert.deepEqual(session.memory, [])
})

test('a read-only answer beginning with a past participle is preserved', async () => {
  const session = create({
    async plan() { return response({ name: 'done', text: 'Saved searches and Downloads' }) },
  })
  await session.submit('List the folders')
  assert.equal(session.state.progress.receipt.answerText, 'Saved searches and Downloads')
  assert.equal(summarizeStateForSpeech(session.state, { lang: 'en' }), 'Answer ready.')
})

test('preview mode never turns a model receipt into a successful memory', async () => {
  const session = create({
    async plan() { return response({ name: 'done', text: 'Done' }) },
    perform() { assert.fail('unexpected input') },
  })
  session.config.dryRun = true
  await session.submit('Click Save')
  assert.match(session.state.text, /未执行真实输入/)
  assert.equal(session.state.progress.receipt.verification, 'preview')
  assert.equal(summarizeStateForSpeech(session.state, { lang: 'en' }), 'Preview complete.')
  assert.deepEqual(session.memory, [])
})

test('a literal button label stays an answer in desktop and preview modes', async () => {
  for (const [dryRun, goal] of [
    [false, 'What does the button say?'], [true, 'What does the button say?'],
    [false, '这个按钮上写着什么？'], [true, '¿Qué dice el botón?'], [false, 'O que diz o botão?'],
  ]) {
    const session = create({ plan: async () => response({ name: 'done', text: '已完成' }) })
    session.config.dryRun = dryRun
    await session.submit(goal)
    assert.equal(session.state.text, '已完成')
    assert.equal(session.state.fromModel, true)
    assert.equal(session.state.progress.receipt.mode, 'answer')
    assert.equal(session.state.progress.receipt.answerText, '已完成')
    assert.notEqual(session.state.progress.receipt.verification, 'verified')
  }
})

test('a polite request is not a label even when the verb is unfamiliar', async () => {
  for (const [dryRun, goal] of [
    [true, 'Could you delete this file?'], [true, 'Can you archive it?'], [false, 'Can you archive it?'],
  ]) {
    const session = create({ plan: async () => response({ name: 'done', text: '已完成' }) })
    session.config.dryRun = dryRun
    await session.submit(goal)
    assert.match(session.state.text, dryRun ? /未执行真实输入/ : /未执行操作/)
    assert.equal(session.state.answer, undefined)
    assert.ok(!session.memory.some(entry => entry.result === '已完成'))
  }
})
