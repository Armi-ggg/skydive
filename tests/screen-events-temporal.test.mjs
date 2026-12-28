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

test('a collapsed scroll is still a change after a quiet interval', () => {
  let clock = 1000
  const buf = new ScreenEventBuffer({ now: () => clock })
  const scroll = (seq) => buf.admit({
    seq, ts: clock, focus: 'Editor', kind: 'scroll', action: 'scrolled', confidence: 1,
    detail: { direction: 'down', deltaY: 50 },
  })
  scroll(1)
  clock = 2000
  buf.recordUnchanged({ seq: 2 })
  clock = 4500
  assert.equal(scroll(3).collapsed, true)
  const ctx = buf.context()
  assert.equal(ctx.recentEvents.length, 1)
  assert.equal(ctx.recentEvents[0].repeatCount, 2)
  assert.equal(ctx.temporal.unchangedCount, 0)
  assert.equal(ctx.temporal.lastChangeTs, clock)
  assert.equal(assessPlanningEvidence(ctx, {}, { now: clock, stallAfterMs: 3000 }).needsFullFrame, false)
})

test('invalid unchanged reports cannot advance evidence freshness or the stall clock', () => {
  let clock = 4500
  const buf = new ScreenEventBuffer({ now: () => clock, maxAgeMs: 1000 })
  buf.invalidate('init', { epoch: 2, policyRevision: 3, focus: 'Editor' })
  assert.equal(buf.recordUnchanged({ seq: 10 }).recorded, true)
  const before = buf.context()
  for (const report of [
    { seq: 8 }, { seq: 10 }, { seq: 10.5 }, {}, { seq: 11, ts: 4400 }, { seq: 11, ts: 100000 },
    { seq: 11, policy: 'exclude' }, { seq: 11, ts: NaN }, { seq: 11, epoch: 1 }, { seq: 11, policyRevision: 2 }, { seq: 11, focus: 'Other' },
  ]) {
    assert.equal(buf.recordUnchanged(report).recorded, false)
    const after = buf.context()
    assert.equal(after.latestSeq, before.latestSeq)
    assert.equal(after.latestTs, before.latestTs)
    assert.deepEqual(after.temporal, before.temporal)
  }
  clock += 2000
  assert.equal(buf.recordUnchanged({ seq: 11, ts: 4600 }).reason, 'expired')
  buf.invalidate('policy_changed', { policy: 'exclude' })
  assert.equal(buf.recordUnchanged({ seq: 11 }).reason, 'policy_blocked')
  assert.equal(buf.context().temporal.unchangedCount, 0)
})
