const cues = {
  countdown: { waveform: "sine", startHz: 880, endHz: 880, duration: 0.08, volume: 0.10 },
  action: { waveform: "triangle", startHz: 340, endHz: 520, duration: 0.075, volume: 0.12 },
  capture: { waveform: "triangle", startHz: 420, endHz: 145, duration: 0.16, volume: 0.20 }
} satisfies Record<string, {
  waveform: OscillatorType;
  startHz: number;
  endHz: number;
  duration: number;
  volume: number;
}>;

export function createMatchSounds() {
  let context: AudioContext | undefined;
  let disposed = false;

  // Browsers require a user gesture to start audio. Retry on later gestures if needed.
  function unlock() {
    if (disposed || typeof window === "undefined") return;
    const Audio = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    try {
      context ??= new Audio();
      if (context.state !== "running") void context.resume().catch(() => {});
    } catch {
      // Audio may be unavailable on this device.
    }
  }

  function play(sound: keyof typeof cues) {
    if (context?.state !== "running") return;
    const cue = cues[sound];
    const start = context.currentTime;
    const end = start + cue.duration;
    const oscillator = context.createOscillator();
    const gain = context.createGain();

    oscillator.type = cue.waveform;
    oscillator.frequency.setValueAtTime(cue.startHz, start);
    oscillator.frequency.exponentialRampToValueAtTime(cue.endHz, end);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(cue.volume, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.001, end);
    oscillator.connect(gain).connect(context.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
    oscillator.start(start);
    oscillator.stop(end);
  }

  function dispose() {
    disposed = true;
    if (context) void context.close().catch(() => {});
    context = undefined;
  }

  return { unlock, play, dispose };
}
