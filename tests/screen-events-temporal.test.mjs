import assert from 'node:assert/strict'
import test from 'node:test'
import { createStateObserver } from '../desktop/state-observer.mjs'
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

test('quiet frames reach the planner, with refresh only at the requested threshold', async () => {
  let clock = 1000
  const requests = []
  const observer = createStateObserver({
    now: () => clock,
    requestFreshFrame: async (request) => {
      requests.push(request)
      return { fresh: true }
    },
  })
  const sample = { focus: 'Editor', screen: 'Document', ocr: [{ text: 'Loading...' }] }
  await observer.observe(sample)
  for (clock of [2000, 3500, 4500]) {
    const observation = await observer.observe(sample)
    assert.equal(observation.unchanged, true)
    assert.equal(observation.events.length, 0)
  }
  const summary = await observer.requestEvidenceForPlan({ minSeq: 4 })
  assert.equal(summary.mode, 'summary')
  assert.equal(summary.promptContext.unchangedCount, 3)
  assert.equal(summary.promptContext.elapsedSinceChangeMs, 3500)
  assert.equal(observer.admitAsyncReport({ seq: 3, ts: clock, focus: 'Editor' }).reason, 'late_report')
  for (const stallAfterMs of [3501, 0, -1, NaN, '3000']) {
    assert.equal((await observer.requestEvidenceForPlan({ stallAfterMs })).mode, 'summary')
  }
  assert.equal(requests.length, 0)
  const refresh = await observer.requestEvidenceForPlan({ stallAfterMs: 3500 })
  assert.equal(refresh.mode, 'full_frame')
  assert.deepEqual(refresh.assessment.reasons, ['ui_stalled'])
  assert.equal(refresh.authorizesAction, false)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].permission, 'original')
  assert.equal(requests[0].seq, 4)

  await observer.observe({ ...sample, screen: 'Saved' })
  assert.equal('unchangedCount' in observer.getPromptContext(), false)
  assert.equal((await observer.requestEvidenceForPlan({ stallAfterMs: 1 })).mode, 'summary')
})

test('stall refresh respects authorization, policy changes and stop', async () => {
  let clock = 1000
  const observer = createStateObserver({
    now: () => clock,
    isAuthorized: ({ kind }) => kind === 'observe',
    requestFreshFrame: () => assert.fail('unexpected capture'),
  })
  const sample = { focus: 'Editor', screen: 'Document' }
  await observer.observe(sample)
  clock += 1500
  await observer.observe(sample)
  const denied = await observer.requestEvidenceForPlan({ stallAfterMs: 1000 })
  assert.equal(denied.mode, 'blocked')
  assert.deepEqual(denied.assessment.reasons, ['ui_stalled', 'unauthorized'])
  observer.setPolicyRevision(1, 'exclude')
  assert.equal(observer.getPromptContext(), null)
  assert.equal(observer.getContext().temporal.unchangedCount, 0)
  assert.equal((await observer.requestEvidenceForPlan({ stallAfterMs: 1 })).mode, 'blocked')
  observer.setPolicyRevision(2, 'allow')
  await observer.observe(sample)
  await observer.observe(sample)
  assert.equal(observer.getContext().temporal.unchangedCount, 1)
  observer.stop()
  assert.equal(observer.getContext().temporal.unchangedCount, 0)
})

test('opaque image keys stay local and gaps in observation start a new baseline', async () => {
  let clock = 1000
  const observer = createStateObserver({
    maxAgeMs: 1000,
    now: () => clock,
    localModel: () => assert.fail('fingerprints have no content to refine'),
  })
  const sample = { source: 'frame', focus: 'Editor', frameKey: 'private-image-key' }
  await observer.observe(sample)
  clock += 100
  await observer.observe(sample)
  assert.equal(observer.getPromptContext().unchangedCount, 1)
  clock += 1100
  const baseline = await observer.observe(sample)
  assert.equal(baseline.unchanged, false)
  assert.equal(baseline.context.temporal.unchangedCount, 0)
  assert.doesNotMatch(JSON.stringify(baseline), /private-image-key/)
  assert.equal(observer.stats.localModelCalls, 0)
})

test('a full frame without a usable comparison base does not count as unchanged', async () => {
  const observer = createStateObserver({ frameDeltaLimits: { maxBytes: 1 } })
  const frame = { width: 2, height: 2, pixels: Buffer.alloc(16) }
  await observer.observe({ frame })
  const next = await observer.observe({ frame })
  assert.equal(next.delta.kind, 'full')
  assert.equal(next.unchanged, false)
  assert.equal(next.context.temporal.unchangedCount, 0)
  assert.equal(next.events[0].requiresFreshFrame, true)
})

test('a repeated frame cannot make old evidence fresh while local refinement is pending', async () => {
  let clock = 1000
  const pending = Promise.withResolvers()
  const observer = createStateObserver({
    now: () => clock,
    localModel: ({ seq }) => seq === 2 ? pending.promise : null,
  })
  await observer.observe({ screen: 'Inbox' })
  clock += 4000
  const changing = observer.observe({ screen: 'Drafts' })
  clock += 100
  const repeated = await observer.observe({ screen: 'Drafts' })
  pending.resolve({ kind: 'task_state', action: 'updated', summary: 'Late annotation', confidence: 1 })
  assert.equal((await changing).reason, 'late_report')
  assert.equal(repeated.unchanged, true)
  assert.equal(repeated.context.temporal.elapsedSinceChangeMs, 100)
  assert.equal(repeated.context.recentEvents.at(-1).detail.toScreen, 'Drafts')
  const plan = await observer.requestEvidenceForPlan({ stallAfterMs: 3000 })
  assert.equal(plan.mode, 'summary')
  assert.doesNotMatch(JSON.stringify(plan.promptContext), /Late annotation/)
})

test('a rejected observation cannot replace the next comparison baseline', async () => {
  const observer = createStateObserver({ now: () => 2000 })
  await observer.observe({ screen: 'Inbox', ts: 1900 })
  for (const ts of [1800, NaN, 100000]) {
    const invalid = await observer.observe({ screen: 'Drafts', ts })
    assert.equal(invalid.admitted, false)
    assert.equal(invalid.context.latestTs, 1900)
  }
  const changed = await observer.observe({ screen: 'Drafts', ts: 2000 })
  assert.equal(changed.unchanged, false)
  assert.equal(changed.events[0].detail.toScreen, 'Drafts')
})
