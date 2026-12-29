import test from 'node:test'
import assert from 'node:assert/strict'
import { LiveSession } from '../desktop/live/session.mjs'

test('speech received during a running desktop action stays local until the current reply drains', () => {
  const live = new LiveSession({ apiKey: 'local-test-key', autoBargeIn: false, Socket: class FakeSocket {} })
  const sent = []
  live.ready = true
  live.closed = false
  live.micActive = true
  live.speaking = true
  live.sessionId = 'session-test'
  live.turnId = 'turn-test'
  live.playbackTurnId = 'turn-test'
  live.playbackSeq = 4
  live.turnGenerationComplete = true
  live.socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(value) { sent.push(JSON.parse(value)) },
  }

  // The tool is still executing even if the assistant's audio is momentarily quiet.
  live.speaking = false
  live.pendingCalls.set('call-test', { callId: 'call-test' })
  const speech = new Float32Array(1600).fill(0.2)
  assert.equal(live.pushAudio(speech), true)
  assert.equal(sent.length, 0)
  assert.ok(live.deferredSpeechSamples >= speech.length)

  // The action finishes. The queued speech is sent only after the response boundary.
  live.pendingCalls.clear()
  live.speaking = true
  assert.equal(live.notifyPlaybackEnded({
    sessionId: 'session-test',
    turnId: 'turn-test',
    playbackSeq: 4,
  }), true)
  assert.equal(live.deferredSpeechSamples, 0)
  assert.equal(sent.length, 1)
  assert.equal(typeof sent[0].realtimeInput?.audio?.data, 'string')
  live.close('test-complete')
})
