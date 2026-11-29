// Background music against speech. WCAG 1.4.7 «Low or No Background Audio»: the background is at least 20 dB below the speech.
// The volume setting is a multiplier of a track, and tracks differ by 15 dB and more, so the same setting was inaudible with one
// track and loud with another (owner, 21.11.2026). The music is only lowered here, never raised.
export const SPEECH_OVER_MUSIC = 20;

/** Integrated loudness (LUFS) of an audio file from the ebur128 report of ffmpeg, or null when it cannot be measured. */
export function parseLoudness(report) {
  const summary = `${report || ""}`.split("Integrated loudness:").pop();
  const value = Number(summary?.match(/I:\s*(-?[\d.]+)\s*LUFS/u)?.[1]);
  return Number.isFinite(value) && value > -70 ? value : null; // -70 is the gate: silence
}

/** The music multiplier for a video with speech: the chosen one, or the one that keeps the music 20 LU below the voice. */
export function musicVolumeUnderSpeech(volume, voiceLufs, musicLufs, gap = SPEECH_OVER_MUSIC) {
  const chosen = Math.max(0, Math.min(1, Number(volume) || 0));
  if (voiceLufs === null || musicLufs === null || !Number.isFinite(voiceLufs) || !Number.isFinite(musicLufs)) return chosen;
  return Math.min(chosen, Number((10 ** ((voiceLufs - gap - musicLufs) / 20)).toFixed(4)));
}
