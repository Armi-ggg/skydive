import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalSpeechGate } from '../desktop/live/audio-gate.mjs'

const frame = (value, count = 320) => new Float32Array(count).fill(value)

test('local speech gate does not release silence or low-level room noise', () => {
  const gate = new LocalSpeechGate({ sampleRate: 16000 })
  for (let i = 0; i < 80; i++) {
    assert.deepEqual(gate.push(frame(0)), [])
    assert.deepEqual(gate.push(frame(0.004)), [])
  }
  assert.equal(gate.active, false)
})

test('speech gate emits a pre-roll only after a sustained speech onset', () => {
  const gate = new LocalSpeechGate({ sampleRate: 16000, minSpeechMs: 100, preRollMs: 180 })
  for (let i = 0; i < 4; i++) assert.deepEqual(gate.push(frame(0)), [])
  for (let i = 0; i < 4; i++) assert.deepEqual(gate.push(frame(0.2)), [])
  const first = gate.push(frame(0.2))
  assert.equal(gate.active, true)
  assert.ok(first.length >= 5)
  assert.ok(first.every((chunk) => chunk instanceof Float32Array))
  assert.ok(first.reduce((total, chunk) => total + chunk.length, 0) >= 1600)
})

test('speech gate sends a short silence tail and then goes quiet again', () => {
  const gate = new LocalSpeechGate({ sampleRate: 16000, minSpeechMs: 40, tailMs: 100 })
  assert.ok(gate.push(frame(0.2)).length === 0)
  const speech = gate.push(frame(0.2))
  assert.ok(speech.length >= 1)
  assert.equal(gate.active, true)
  assert.equal(gate.push(frame(0)).length, 1)
  assert.equal(gate.active, true)
  assert.equal(gate.push(frame(0)).length, 1)
  assert.equal(gate.active, true)
  assert.equal(gate.push(frame(0)).length, 1)
  assert.equal(gate.active, false)
  assert.deepEqual(gate.push(frame(0)), [])
})

test('reset discards buffered speech and starts from silence', () => {
  const gate = new LocalSpeechGate({ sampleRate: 16000, minSpeechMs: 40 })
  gate.push(frame(0.2))
  gate.reset()
  assert.equal(gate.active, false)
  assert.deepEqual(gate.push(frame(0)), [])
})
