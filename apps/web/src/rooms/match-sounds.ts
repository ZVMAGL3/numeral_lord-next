interface Voice {
  readonly waveform: OscillatorType | "noise";
  readonly startHz: number;
  readonly endHz: number;
  readonly duration: number;
  readonly volume: number;
  readonly delay?: number;
}

const cues = {
  countdown: [{ waveform: "sine", startHz: 880, endHz: 880, duration: 0.08, volume: 0.10 }],
  "select-unit": [{ waveform: "sine", startHz: 1120, endHz: 910, duration: 0.036, volume: 0.065 }],
  "attack-blocked": [
    { waveform: "triangle", startHz: 195, endHz: 77, duration: 0.105, volume: 0.14 },
    { waveform: "noise", startHz: 1800, endHz: 600, duration: 0.055, volume: 0.14 }
  ],
  "power-loss": [
    { waveform: "square", startHz: 560, endHz: 240, duration: 0.115, volume: 0.075, delay: 0.025 },
    { waveform: "square", startHz: 235, endHz: 120, duration: 0.10, volume: 0.05, delay: 0.13 }
  ]
} satisfies Record<string, readonly Voice[]>;

const terrainCues = new Map<string, readonly Voice[]>([
  ["core/plain", [
    { waveform: "triangle", startHz: 235, endHz: 100, duration: 0.068, volume: 0.11 },
    { waveform: "noise", startHz: 980, endHz: 480, duration: 0.075, volume: 0.10 }
  ]],
  ["core/ocean", [
    { waveform: "noise", startHz: 2450, endHz: 800, duration: 0.16, volume: 0.20 },
    { waveform: "sine", startHz: 690, endHz: 280, duration: 0.08, volume: 0.085 },
    { waveform: "sine", startHz: 470, endHz: 230, duration: 0.07, volume: 0.04, delay: 0.069 }
  ]],
  ["core/stronghold", [
    { waveform: "triangle", startHz: 645, endHz: 610, duration: 0.14, volume: 0.10 },
    { waveform: "sine", startHz: 1480, endHz: 1440, duration: 0.10, volume: 0.055 },
    { waveform: "noise", startHz: 4200, endHz: 2500, duration: 0.035, volume: 0.085 }
  ]]
]);

function workshopTerrainCue(terrainId: string): readonly Voice[] {
  // Stable pitch and interval share a sound across clients with the same terrain ID.
  let hash = 2166136261;
  for (let i = 0; i < terrainId.length; i += 1) {
    hash = Math.imul(hash ^ terrainId.charCodeAt(i), 16777619);
  }
  const seed = hash >>> 0;
  const pitch = 260 + seed % 250;
  const secondPitch = pitch * (0.72 + ((seed >>> 23) % 7) * 0.10);
  return [
    { waveform: "triangle", startHz: pitch, endHz: pitch * 0.8, duration: 0.085, volume: 0.10 },
    { waveform: "sine", startHz: secondPitch, endHz: secondPitch, duration: 0.06, volume: 0.065, delay: 0.035 }
  ];
}

function createNoiseBuffer(audio: AudioContext): AudioBuffer {
  const buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * 0.16), audio.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.random() * 2 - 1;
  return buffer;
}

export function createMatchSounds() {
  let context: AudioContext | undefined;
  let noiseBuffer: AudioBuffer | undefined;
  let resuming: Promise<void> | undefined;
  let disposed = false;

  // Browsers require a user gesture to start audio. Retry on later gestures if needed.
  function unlock() {
    if (disposed || typeof window === "undefined") return;
    const Audio = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    try {
      context ??= new Audio();
      if (context.state !== "running" && !resuming) {
        resuming = context.resume().catch(() => {}).finally(() => { resuming = undefined; });
      }
    } catch {
      // Audio may be unavailable on this device.
    }
  }

  function play(sound: keyof typeof cues) {
    if (sound === "select-unit" && context?.state !== "running" && resuming) {
      // The unlocking gesture can also be the first unit selection.
      void resuming.then(() => playCue(cues[sound]));
      return;
    }
    playCue(cues[sound]);
  }

  function playTerrain(terrainId: string) {
    playCue(terrainCues.get(terrainId) ?? workshopTerrainCue(terrainId));
  }

  function playCue(voices: readonly Voice[]) {
    const audio = context;
    if (audio?.state !== "running") return;
    try {
      const now = audio.currentTime;
      for (const voice of voices) playVoice(audio, voice, now);
    } catch {
      // Audio failures must not interrupt command processing.
    }
  }

  function playVoice(audio: AudioContext, voice: Voice, now: number) {
    const start = now + (voice.delay ?? 0);
    const end = start + voice.duration;
    const gain = audio.createGain();
    let source: AudioScheduledSourceNode;
    let frequency: AudioParam;
    let filter: BiquadFilterNode | undefined;

    if (voice.waveform === "noise") {
      const noise = audio.createBufferSource();
      filter = audio.createBiquadFilter();
      noise.buffer = noiseBuffer ??= createNoiseBuffer(audio);
      noise.loop = true;
      filter.type = "bandpass";
      filter.Q.value = 0.7;
      noise.connect(filter).connect(gain);
      source = noise;
      frequency = filter.frequency;
    } else {
      const oscillator = audio.createOscillator();
      oscillator.type = voice.waveform;
      oscillator.connect(gain);
      source = oscillator;
      frequency = oscillator.frequency;
    }

    frequency.setValueAtTime(voice.startHz, start);
    frequency.exponentialRampToValueAtTime(voice.endHz, end);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(voice.volume, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.001, end);
    gain.connect(audio.destination);
    source.onended = () => {
      source.disconnect();
      filter?.disconnect();
      gain.disconnect();
    };
    source.start(start);
    source.stop(end);
  }

  function dispose() {
    disposed = true;
    if (context) void context.close().catch(() => {});
    context = undefined;
    noiseBuffer = undefined;
  }

  return { unlock, play, playTerrain, dispose };
}
