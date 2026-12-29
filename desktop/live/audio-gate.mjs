// Local speech gate for Live Voice. Audio stays on-device until speech is detected.
export class LocalSpeechGate {
  constructor({
    sampleRate = 16000,
    threshold = 0.012,
    minSpeechMs = 100,
    preRollMs = 180,
    tailMs = 480,
    maxPreRollMs = 260,
  } = {}) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000) throw Error('Invalid speech-gate sample rate')
    this.sampleRate = sampleRate
    this.threshold = Math.max(0.001, Number(threshold) || 0.012)
    this.minSpeechSamples = Math.max(1, Math.round(sampleRate * minSpeechMs / 1000))
    this.preRollSamples = Math.max(1, Math.round(sampleRate * preRollMs / 1000))
    this.tailSamples = Math.max(1, Math.round(sampleRate * tailMs / 1000))
    this.maxPreRollSamples = Math.max(this.preRollSamples, Math.round(sampleRate * maxPreRollMs / 1000))
    this.reset()
  }

  reset() {
    this.active = false
    this.voicedSamples = 0
    this.silenceSamples = 0
    this.bufferedSamples = 0
    this.preRoll = []
  }

  energy(samples) {
    if (!samples?.length) return 0
    let sum = 0
    for (let i = 0; i < samples.length; i++) {
      const value = Number(samples[i]) || 0
      sum += value * value
    }
    return Math.sqrt(sum / samples.length)
  }

  remember(samples) {
    const copy = Float32Array.from(samples)
    this.preRoll.push(copy)
    this.bufferedSamples += copy.length
    while (this.bufferedSamples > this.maxPreRollSamples && this.preRoll.length > 1) {
      this.bufferedSamples -= this.preRoll.shift().length
    }
  }

  push(samples) {
    if (!samples?.length) return []
    const voiced = this.energy(samples) >= this.threshold
    if (!this.active) {
      this.remember(samples)
      this.voicedSamples = voiced ? this.voicedSamples + samples.length : 0
      if (this.voicedSamples < this.minSpeechSamples) return []
      this.active = true
      this.silenceSamples = 0
      const ready = this.preRoll
      this.preRoll = []
      this.bufferedSamples = 0
      return ready
    }

    const chunk = Float32Array.from(samples)
    if (voiced) this.silenceSamples = 0
    else this.silenceSamples += chunk.length
    if (this.silenceSamples >= this.tailSamples) {
      this.active = false
      this.voicedSamples = 0
      this.silenceSamples = 0
      this.preRoll = []
      this.bufferedSamples = 0
    }
    return [chunk]
  }
}
