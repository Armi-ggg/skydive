import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ScreenEventBuffer,
  assessPlanningEvidence,
  extractScreenEvents,
  observerPromptContext,
} from '../src/screen-events.mjs'

test('ScreenEventBuffer tracks unchanged frame duration, stall escalation, and resets on new change', () => {
  let clock = 1_000
  const buf = new ScreenEventBuffer({ maxAgeMs: 15_000, now: () => clock })
  const baseSnap = {
    seq: 1,
    ts: clock,
    epoch: 0,
    policyRevision: 0,
    focus: 'Editor',
    screen: 'Document',
    width: 1280,
    height: 720,
    ocr: [{ text: 'Loading...', x: 500, y: 500, width: 100, height: 24 }],
  }
  const initial = extractScreenEvents(null, baseSnap)
  assert.equal(buf.admit(initial.events[0], { now: clock }).admitted, true)
  assert.equal(buf.context({ now: clock }).temporal.unchangedCount, 0)
  assert.equal(buf.context({ now: clock }).temporal.elapsedSinceChangeMs, 0)

  // Three unchanged ticks spanning 3500 ms.
  clock = 2_000
  let u = buf.recordUnchanged({ seq: 2, ts: clock })
  assert.equal(u.recorded, true)
  assert.equal(u.unchangedCount, 1)
  assert.equal(u.elapsedSinceChangeMs, 1_000)

  clock = 3_500
  u = buf.recordUnchanged({ seq: 3, ts: clock })
  assert.equal(u.unchangedCount, 2)
  assert.equal(u.elapsedSinceChangeMs, 2_500)

  clock = 4_500
  u = buf.recordUnchanged({ seq: 4, ts: clock })
  assert.equal(u.unchangedCount, 3)
  assert.equal(u.elapsedSinceChangeMs, 3_500)

  const ctx = buf.context({ now: clock })
  assert.equal(ctx.temporal.unchangedCount, 3)
  assert.equal(ctx.temporal.elapsedSinceChangeMs, 3_500)

  // Backwards-compatible default (no stallAfterMs) does not flag ui_stalled.
  assert.equal(assessPlanningEvidence(ctx, {}, { now: clock }).reasons.includes('ui_stalled'), false)

  // Explicit stall threshold flags ui_stalled and forces fresh frame.
  const stalled = assessPlanningEvidence(ctx, {}, { now: clock, stallAfterMs: 3_000 })
  assert.equal(stalled.needsFullFrame, true)
  assert.equal(stalled.reasons.includes('ui_stalled'), true)

  // Prompt context surfaces compact temporal counters when unchangedCount > 0.
  const promptCtx = observerPromptContext(ctx)
  assert.equal(promptCtx.unchangedCount, 3)
  assert.equal(promptCtx.elapsedSinceChangeMs, 3_500)

  // Reject unchanged observation from a stale focus.
  assert.deepEqual(buf.recordUnchanged({ seq: 5, ts: clock, focus: 'OtherApp' }), {
    recorded: false,
    reason: 'stale_focus',
  })

  // A real event resets the unchanged counter and elapsed timer.
  clock = 5_000
  const next = extractScreenEvents(baseSnap, {
    ...baseSnap,
    seq: 6,
    ts: clock,
    ocr: [{ text: 'Saved', x: 500, y: 500, width: 100, height: 24 }],
  })
  assert.equal(buf.admit(next.events[0], { now: clock }).admitted, true)
  const resetCtx = buf.context({ now: clock })
  assert.equal(resetCtx.temporal.unchangedCount, 0)
  assert.equal(resetCtx.temporal.elapsedSinceChangeMs, 0)
  assert.equal('unchangedCount' in observerPromptContext(resetCtx), false)
})

test('ScreenEventBuffer invalidate clears temporal stall counters', () => {
  const buf = new ScreenEventBuffer({ now: () => 2_000 })
  buf.recordUnchanged({ seq: 1, ts: 2_000 })
  assert.equal(buf.context({ now: 3_000 }).temporal.unchangedCount, 1)
  buf.invalidate('focus_changed', { focus: 'Browser' })
  const ctx = buf.context({ now: 3_000 })
  assert.equal(ctx.temporal.unchangedCount, 0)
  assert.equal(ctx.temporal.unchangedSinceTs, null)
  assert.equal(ctx.temporal.elapsedSinceChangeMs, 0)
})
