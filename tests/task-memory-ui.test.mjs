import test from 'node:test'
import assert from 'node:assert/strict'
import { installTaskMemory } from '../ui/task-memory.mjs'

// Minimal stand-in for the DOM: only the parts the settings panel touches.
function element(tagName = 'div', id = '') {
  return {
    tagName, id, value: '', checked: false, disabled: false, hidden: false, textContent: '', className: '',
    type: '', children: [], onclick: null, onchange: null,
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = nodes },
    focus() {},
  }
}

// Builds the panel over a stub bridge backed by the same stale-edit rules as the real store.
// `failRemove` makes delete reject; `gate` (a promise) holds a delete reply until resolved.
function setup({ items, failRemove = false, gate = null } = {}) {
  const els = new Map()
  const $ = id => {
    if (!els.has(id)) els.set(id, element('div', id))
    return els.get(id)
  }
  globalThis.document = { createElement: tag => element(tag) }

  const store = {
    enabled: true,
    destination: { slot: 'main', model: 'model', endpoint: 'endpoint' },
    items,
    attached: null,
    warning: false,
  }
  const actions = []
  const snapshot = () => structuredClone(store)
  const call = async (name, data) => {
    assert.equal(name, 'taskMemory')
    actions.push(data.action)
    if (data.action === 'remove') {
      if (gate) await gate
      if (failRemove) throw Error('TASK_MEMORY_UNAVAILABLE')
      store.items = store.items.filter(item => item.id !== data.id)
    } else if (data.action === 'edit') {
      const current = store.items.find(item => item.id === data.draft.id)
      if (current?.revision !== data.draft.revision) throw Error('TASK_MEMORY_CHANGED')
      Object.assign(current, { title: data.draft.title, summary: data.draft.summary, revision: current.revision + 1 })
    } else if (data.action === 'add') {
      store.items.push({ id: 'new', revision: 1, savedAt: 2, title: data.draft.title, summary: data.draft.summary })
    }
    return snapshot()
  }

  const t = text => text
  const { update } = installTaskMemory({ call, t, $, manage() {} })
  update(snapshot())

  const rowOf = title => $('taskMemoryList').children.find(row => row.children[0].textContent === title)
  const button = (row, label) => row.children.find(child => child.tagName === 'button' && child.textContent === label)
  const fill = (title, summary) => {
    $('taskMemoryTitle').value = title
    $('taskMemorySummary').value = summary
  }
  return { $, actions, store, rowOf, button, fill }
}

const A = { id: 'a', revision: 1, savedAt: 1, title: 'A', summary: 'Fictional summary.' }
const C = { id: 'c', revision: 1, savedAt: 3, title: 'C', summary: 'Other fictional summary.' }

test('deleting the summary being edited ends the edit, so the next save adds a new one', async () => {
  const { $, actions, store, rowOf, button, fill } = setup({ items: [structuredClone(A)] })

  button(rowOf('A'), '编辑').onclick()
  assert.equal($('taskMemoryTitle').value, 'A')
  await button(rowOf('A'), '删除').onclick()

  fill('B', 'Another fictional summary.')
  await $('taskMemorySave').onclick()

  const saveAction = actions.filter(action => action !== 'status').at(-1)
  assert.equal(saveAction, 'add', `save sent action ${saveAction}`)
  assert.deepEqual(store.items.map(item => item.title), ['B'])
  assert.equal($('taskMemoryCancelEdit').hidden, true)
})

test('a failed delete of the edited summary keeps the draft and the edit', async () => {
  const { $, actions, store, rowOf, button, fill } = setup({ items: [structuredClone(A)], failRemove: true })

  button(rowOf('A'), '编辑').onclick()
  await button(rowOf('A'), '删除').onclick()

  assert.equal($('taskMemoryTitle').value, 'A')
  assert.equal($('taskMemoryCancelEdit').hidden, false)
  assert.equal(store.items.length, 1)

  fill('A2', 'Edited fictional summary.')
  await $('taskMemorySave').onclick()

  const saveAction = actions.filter(action => action !== 'status').at(-1)
  assert.equal(saveAction, 'edit', `save sent action ${saveAction}`)
  assert.deepEqual(store.items.map(item => item.title), ['A2'])
})

test('deleting a different summary keeps the edit of the one still open', async () => {
  const { $, actions, store, rowOf, button, fill } = setup({ items: [structuredClone(A), structuredClone(C)] })

  button(rowOf('A'), '编辑').onclick()
  await button(rowOf('C'), '删除').onclick()

  assert.equal($('taskMemoryTitle').value, 'A')
  assert.equal($('taskMemoryCancelEdit').hidden, false)
  assert.deepEqual(store.items.map(item => item.title), ['A'])

  fill('A2', 'Edited fictional summary.')
  await $('taskMemorySave').onclick()

  const saveAction = actions.filter(action => action !== 'status').at(-1)
  assert.equal(saveAction, 'edit', `save sent action ${saveAction}`)
  assert.deepEqual(store.items.map(item => item.title), ['A2'])
})

test('a late delete reply is ignored after the user has moved on to another edit', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { $, actions, store, rowOf, button, fill } = setup({ items: [structuredClone(A), structuredClone(C)], gate })

  button(rowOf('A'), '编辑').onclick()
  const pendingDelete = button(rowOf('A'), '删除').onclick()
  button(rowOf('C'), '编辑').onclick()
  assert.equal($('taskMemoryTitle').value, 'C')

  release()
  await pendingDelete

  assert.equal($('taskMemoryTitle').value, 'C')
  assert.equal($('taskMemoryCancelEdit').hidden, false)
  assert.deepEqual(store.items.map(item => item.title), ['C'])

  fill('C2', 'Edited fictional summary.')
  await $('taskMemorySave').onclick()

  const saveAction = actions.filter(action => action !== 'status').at(-1)
  assert.equal(saveAction, 'edit', `save sent action ${saveAction}`)
  assert.deepEqual(store.items.map(item => item.title), ['C2'])
})
