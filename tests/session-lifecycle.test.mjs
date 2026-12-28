import test from 'node:test'
import assert from 'node:assert/strict'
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
