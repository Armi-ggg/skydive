// Keep the microphone open locally, but only forward speech to a Live provider.
// Speech captured while the assistant is speaking stays in a bounded local queue.
export class LiveSpeechGate {
  constructor({
    sampleRate = 16_000,
    onAudio = () => {},
    threshold = 0.012,
    startMs = 64,
    hangoverMs = 520,
    preRollMs = 180,
    maxBufferedMs = 15_000,
    onOverflow = null,
  } = {}) {
    this.sampleRate = sampleRate
    this.onAudio = onAudio
    this.threshold = threshold
    this.startSamples = Math.max(1, Math.round(sampleRate * startMs / 1000))
    this.hangoverSamples = Math.max(1, Math.round(sampleRate * hangoverMs / 1000))
    this.preRollSamplesLimit = Math.max(1, Math.round(sampleRate * preRollMs / 1000))
    this.maxBufferedSamples = Math.max(this.startSamples, Math.round(sampleRate * maxBufferedMs / 1000))
    this.onOverflow = onOverflow
    this.preRoll = []
    this.preRollSamples = 0
    this.utterance = []
    this.utteranceSamples = 0
    this.voicedSamples = 0
    this.quietSamples = 0
    this.active = false
    this.totalForwardedSamples = 0
  }

  push(samples, { defer = false } = {}) {
    if (!samples || !Number.isInteger(samples.length) || samples.length === 0) return false
    let energy = 0
    for (let i = 0; i < samples.length; i++) {
      const value = Number(samples[i]) || 0
      energy += value * value
    }
    const rms = Math.sqrt(energy / samples.length)
    const voiced = rms >= this.threshold
    const frame = samples instanceof Float32Array ? samples.slice() : Float32Array.from(samples)

    if (!this.active) {
      this.#rememberPreRoll(frame)
      this.voicedSamples = voiced ? this.voicedSamples + frame.length : 0
      if (this.voicedSamples >= this.startSamples) {
        this.active = true
        this.utterance = this.preRoll
        this.utteranceSamples = this.preRollSamples
        this.preRoll = []
        this.preRollSamples = 0
        this.#append(frame, false)
      }
    } else {
      this.#append(frame, !voiced)
      if (voiced) this.quietSamples = 0
      else this.quietSamples += frame.length
      if (this.quietSamples >= this.hangoverSamples) {
        this.active = false
        this.voicedSamples = 0
        this.quietSamples = 0
      }
    }

    if (!defer && this.utterance.length) this.#forwardPending()
    return this.active || this.utterance.length > 0
  }

  #rememberPreRoll(frame) {
    this.preRoll.push(frame)
    this.preRollSamples += frame.length
    while (this.preRollSamples > this.preRollSamplesLimit && this.preRoll.length) {
      this.preRollSamples -= this.preRoll.shift().length
    }
  }

  #append(frame, quiet) {
    this.utterance.push(frame)
    this.utteranceSamples += frame.length
    if (this.utteranceSamples <= this.maxBufferedSamples) return
    // Fail closed rather than forwarding a truncated sentence as an instruction.
    this.utterance = []
    this.utteranceSamples = 0
    this.active = false
    this.voicedSamples = 0
    this.quietSamples = 0
    this.onOverflow?.()
  }

  #forwardPending() {
    const frames = this.utterance
    this.utterance = []
    this.utteranceSamples = 0
    for (const frame of frames) {
      this.onAudio(frame)
      this.totalForwardedSamples += frame.length
    }
  }

  reset() {
    this.preRoll = []
    this.preRollSamples = 0
    this.utterance = []
    this.utteranceSamples = 0
    this.voicedSamples = 0
    this.quietSamples = 0
    this.active = false
  }

  status() {
    return {
      active: this.active,
      bufferedSamples: this.utteranceSamples,
      bufferedMs: Math.round(this.utteranceSamples * 1000 / this.sampleRate),
      totalForwardedSamples: this.totalForwardedSamples,
    }
  }
}
