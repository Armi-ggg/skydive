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
