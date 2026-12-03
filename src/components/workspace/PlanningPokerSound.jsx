import { useEffect, useRef, useState } from 'react'
import { useCopy } from '../../i18n/context'
import { confirmPlanningPokerDeadline } from '../../services/planningPokerService'

function createAmbience(context) {
  const length = context.sampleRate * 8
  const buffer = context.createBuffer(1, length, context.sampleRate)
  const samples = buffer.getChannelData(0)
  let noise = 0
  for (let index = 0; index < length; index += 1) {
    const phase = index / length
    noise = noise * 0.94 + (Math.random() - 0.5) * 0.06
    const fade = Math.min(1, phase * 80, (1 - phase) * 80)
    // A quiet fire texture under a slow, original three-note chord.
    const chord = Math.sin(2 * Math.PI * phase * 880) * (0.6 + 0.4 * Math.cos(2 * Math.PI * phase))
      + Math.sin(2 * Math.PI * phase * 1046) * (0.6 - 0.4 * Math.cos(2 * Math.PI * phase))
      + Math.sin(2 * Math.PI * phase * 1318) * 0.35
    samples[index] = noise * fade * 0.75 + chord * 0.045
  }
  const source = context.createBufferSource()
  source.buffer = buffer
  source.loop = true
  return source
}

function playTimerChime(context, destination) {
  const start = context.currentTime
  for (const [index, note] of [523.25, 392].entries()) {
    const oscillator = context.createOscillator()
    const envelope = context.createGain()
    const time = start + index * 0.18
    oscillator.frequency.value = note
    envelope.gain.setValueAtTime(0, time)
    envelope.gain.linearRampToValueAtTime(0.2, time + 0.02)
    envelope.gain.exponentialRampToValueAtTime(0.001, time + 0.25)
    oscillator.connect(envelope).connect(destination)
    oscillator.start(time)
    oscillator.stop(time + 0.26)
    oscillator.onended = () => { oscillator.disconnect(); envelope.disconnect() }
  }
}

export default function PlanningPokerSound({ expiredRoundId, expiredEndsAt }) {
  const t = useCopy('planning')
  const audioRef = useRef(null)
  const announcedRef = useRef(new Set())
  const [ambience, setAmbience] = useState(false)
  const [chime, setChime] = useState(false)
  const [ambienceVolume, setAmbienceVolume] = useState(30)
  const [chimeVolume, setChimeVolume] = useState(40)
  const [muted, setMuted] = useState(false)
  const [unavailable, setUnavailable] = useState(false)

  async function enableAudio(update, enabled) {
    setUnavailable(false)
    if (!enabled) { update(false); return }
    try {
      if (!audioRef.current) {
        const Audio = window.AudioContext || window.webkitAudioContext
        const context = new Audio()
        const ambientGain = context.createGain()
        const chimeGain = context.createGain()
        ambientGain.gain.value = 0
        chimeGain.gain.value = 0
        ambientGain.connect(context.destination)
        chimeGain.connect(context.destination)
        audioRef.current = { context, ambientGain, chimeGain, source: null }
      }
      const engine = audioRef.current
      await engine.context.resume()
      if (audioRef.current === engine) update(true)
    } catch {
      setUnavailable(true)
    }
  }

  useEffect(() => {
    const engine = audioRef.current
    if (!engine) return
    const { context, ambientGain, chimeGain } = engine
    ambientGain.gain.setTargetAtTime(muted ? 0 : ambienceVolume / 100, context.currentTime, 0.04)
    chimeGain.gain.setTargetAtTime(muted ? 0 : chimeVolume / 100, context.currentTime, 0.04)
    if (ambience && !engine.source) {
      engine.source = createAmbience(context)
      engine.source.connect(ambientGain)
      engine.source.start()
    } else if (!ambience && engine.source) {
      engine.source.stop()
      engine.source.disconnect()
      engine.source = null
    }
  }, [ambience, ambienceVolume, chime, chimeVolume, muted])

  useEffect(() => {
    if (!expiredRoundId || !expiredEndsAt) return
    const key = `${expiredRoundId}:${expiredEndsAt}`
    if (announcedRef.current.has(key)) return
    const engine = audioRef.current
    if (!chime || muted || engine?.context.state !== 'running') {
      announcedRef.current.add(key)
      return
    }

    let obsolete = false
    // Realtime can deliver a deadline extension after the local countdown reaches zero.
    confirmPlanningPokerDeadline(expiredRoundId, expiredEndsAt).then((confirmed) => {
      if (obsolete) return
      announcedRef.current.add(key)
      if (confirmed && audioRef.current === engine) playTimerChime(engine.context, engine.chimeGain)
    }).catch(() => {})
    return () => { obsolete = true }
  }, [chime, expiredEndsAt, expiredRoundId, muted])

  useEffect(() => () => {
    const engine = audioRef.current
    audioRef.current = null
    if (engine) void engine.context.close().catch(() => {})
  }, [])

  return (
    <details className="planning-poker-room__sound">
      <summary>{t('room_audio')}</summary>
      <div className="planning-poker-room__sound-controls">
        <label><input type="checkbox" checked={chime} onChange={(event) => enableAudio(setChime, event.target.checked)} /> {t('room_audio_timer')}</label>
        <label>{t('room_audio_timer_volume')}<input type="range" min="0" max="100" value={chimeVolume} onChange={(event) => setChimeVolume(Number(event.target.value))} /></label>
        <label><input type="checkbox" checked={ambience} onChange={(event) => enableAudio(setAmbience, event.target.checked)} /> {t('room_audio_ambience')}</label>
        <label>{t('room_audio_ambience_volume')}<input type="range" min="0" max="100" value={ambienceVolume} onChange={(event) => setAmbienceVolume(Number(event.target.value))} /></label>
        <label><input type="checkbox" checked={muted} onChange={(event) => setMuted(event.target.checked)} /> {t('room_audio_mute')}</label>
        {unavailable ? <p role="status">{t('room_audio_unavailable')}</p> : null}
      </div>
    </details>
  )
}
