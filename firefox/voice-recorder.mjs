export class VoiceRecorder {
  constructor({ mediaDevices = globalThis.navigator?.mediaDevices, Recorder = globalThis.MediaRecorder, maxBytes = 4 * 1024 * 1024 } = {}) {
    this.mediaDevices = mediaDevices; this.Recorder = Recorder; this.maxBytes = maxBytes; this.recorder = null; this.stream = null; this.parts = []; this.size = 0;
  }
  async start() {
    if (!this.mediaDevices?.getUserMedia || !this.Recorder) throw new Error("voice_unavailable");
    this.stream = await this.mediaDevices.getUserMedia({ audio: true }); this.parts = [];
    this.recorder = new this.Recorder(this.stream);
    this.recorder.addEventListener("dataavailable", (event) => { if (event.data?.size) { this.parts.push(event.data); this.size += event.data.size; } });
    this.recorder.start();
  }
  stop() {
    if (!this.recorder || this.recorder.state === "inactive") throw new Error("not_recording");
    return new Promise((resolve, reject) => {
      this.recorder.addEventListener("stop", () => {
        const blob = new Blob(this.parts, { type: this.recorder.mimeType || "audio/webm" });
        for (const track of this.stream?.getTracks?.() || []) track.stop();
        this.recorder = null; this.stream = null; this.parts = [];
        if (this.size > this.maxBytes) { this.size = 0; reject(new Error("audio_too_large")); return; }
        this.size = 0; resolve(blob);
      }, { once: true });
      this.recorder.addEventListener("error", (event) => {
        for (const track of this.stream?.getTracks?.() || []) track.stop();
        this.recorder = null; this.stream = null; this.parts = []; this.size = 0;
        reject(event.error || new Error("recording_failed"));
      }, { once: true });
      this.recorder.stop();
    });
  }
}
