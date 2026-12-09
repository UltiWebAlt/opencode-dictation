// Records the microphone and stops after a stretch of silence.
//
// Used by the dictation TUI plugin, which runs until no audio has been heard
// for a while, and by the voice_input model tool, which records for a fixed
// time. Both transcribe locally with whisper.cpp.

import { spawn } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"

export const DEFAULT_RECORD_SECONDS = 15
export const MAX_RECORD_SECONDS = 120
export const VOICE_INPUT_DESCRIPTION =
  "When the user asks to speak, record their microphone for the requested number of seconds and return the transcript from local whisper.cpp."

const SAMPLE_RATE = 16000
const BYTES_PER_SAMPLE = 2

const RECORDERS = [
  { command: "pw-record", args: ["--rate", String(SAMPLE_RATE), "--channels", "1", "--format", "s16"] },
  { command: "arecord", args: ["-q", "-r", String(SAMPLE_RATE), "-c", "1", "-f", "S16_LE", "-t", "wav"] },
  { command: "parecord", args: ["--rate", String(SAMPLE_RATE), "--channels", "1", "--format", "s16le", "--file-format=wav"] },
]

function wavHeader(dataBytes) {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + dataBytes, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28)
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(dataBytes, 40)
  return header
}

// Wraps raw PCM from repeated recordings into one WAV file.
export class PcmRecorder {
  #chunks = []
  #bytes = 0

  get bytes() {
    return this.#bytes
  }

  get seconds() {
    return this.#bytes / (SAMPLE_RATE * BYTES_PER_SAMPLE)
  }

  append(pcm) {
    this.#chunks.push(pcm)
    this.#bytes += pcm.length
  }

  buffer() {
    return Buffer.concat([wavHeader(this.#bytes), ...this.#chunks])
  }

  async write(path) {
    await writeFile(path, this.buffer())
    return this.seconds
  }
}

function findExecutable(command, cwd) {
  const candidates = command.includes("/")
    ? [resolve(cwd, command)]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(cwd, dir, command))

  return candidates.find((path) => {
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false
      accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

// Runs a command, storing output and optionally ending it after a while.
// The returned handle can stop it early and resolve once it has exited.
function start(command, args, { cwd, signal, stderr = "pipe", stdout = "ignore", stopMs, env }) {
  const child = spawn(command, args, {
    cwd,
    env,
    signal,
    killSignal: "SIGINT",
    stdio: ["ignore", stdout, stderr],
  })
  const output = []
  let err = ""
  let signalSent = false
  let killTimer
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    err = (err + chunk).slice(-8192)
  })
  child.stdout?.on("data", (chunk) => output.push(chunk))
  const closed = new Promise((resolveClosed, rejectClosed) => {
    child.once("error", rejectClosed)
    child.once("close", (code) => {
      clearTimeout(stopTimer)
      clearTimeout(killTimer)
      resolveClosed({ code, stderr: err, stopped: signalSent, stdout: Buffer.concat(output) })
    })
  })
  const stopTimer = stopMs === undefined ? undefined : setTimeout(() => stop(), stopMs)
  function stop() {
    if (child.exitCode !== null) return
    signalSent = child.kill("SIGINT")
    if (signalSent) killTimer = setTimeout(() => child.kill("SIGKILL"), 2000)
  }
  return { child, closed, stop }
}

// Reports the loudest sample so a silent or muted mic is distinguishable from a model miss.
async function describeLevel(wav, cwd) {
  const ffmpeg = findExecutable("ffmpeg", cwd)
  if (!ffmpeg) return ""
  const { stderr } = await start(ffmpeg, ["-hide_banner", "-nostdin", "-i", wav, "-af", "volumedetect", "-f", "null", "-"], { cwd }).closed
  const peak = stderr.match(/max_volume:\s*(-?[\d.]+) dB/)
  const mean = stderr.match(/mean_volume:\s*(-?[\d.]+) dB/)
  if (!peak) return ""
  return ` (input peak ${peak[1]} dB${mean ? `, mean ${mean[1]} dB` : ""})`
}

// Node 22's promise-based stat does not support throwIfNoEntry.
async function statIfPresent(path) {
  try {
    return await stat(path)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    return undefined
  }
}

// Records until the recorder stops itself, for a fixed duration.
async function record(wav, seconds, { cwd, signal }) {
  const errors = []
  for (const { command, args } of RECORDERS) {
    signal?.throwIfAborted()
    const executable = findExecutable(command, cwd)
    if (!executable) continue
    await rm(wav, { force: true })
    const result = await start(executable, [...args, wav], {
      cwd,
      signal,
      stopMs: seconds * 1000,
    }).closed
    const file = await statIfPresent(wav)
    if ((result.code === 0 || result.stopped) && file?.size >= 1024) return
    errors.push(`${command}: ${result.stderr || "no audio captured"}`)
  }
  throw new Error(errors.length
    ? `Recording failed (${errors.join("; ")}).`
    : "No microphone recorder found. Install pw-record, arecord, or parecord.")
}

// Starts a recorder that writes raw PCM to stdout. Each listen() call records
// one window and reports its level, so silence can end a longer recording.
export function openRecorder({ cwd = process.cwd(), signal, sampleRate = SAMPLE_RATE, runtimeDir } = {}) {
  const recorder = RECORDERS.map(({ command, args }) => ({ command, args, executable: findExecutable(command, cwd) }))
    .find(({ executable }) => executable)
  if (!recorder) {
    throw new Error("No microphone recorder found. Install pw-record, arecord, or parecord.")
  }
  const { command, executable } = recorder
  // Request raw samples explicitly; pw-record defaults to an AU container for '-'.
  const args = command === "pw-record"
    ? ["--raw", "--rate", String(sampleRate), "--channels", "1", "--format", "s16", "-"]
    : command === "arecord"
      ? ["-q", "-r", String(sampleRate), "-c", "1", "-f", "S16_LE", "-t", "raw"]
      : ["--rate", String(sampleRate), "--channels", "1", "--format", "s16le", "--raw"]

  const pcm = new PcmRecorder()
  const env = runtimeDir ? { ...process.env, PIPEWIRE_RUNTIME_DIR: runtimeDir } : undefined

  async function listen(ms) {
    const handle = start(executable, args, { cwd, env, signal, stdout: "pipe", stopMs: ms })
    const { code, stderr, stopped, stdout } = await handle.closed
    if (code !== 0 && !stopped) return { stderr: stderr.trim() }
    pcm.append(stdout)
    return { peak: peakOf(stdout), bytes: stdout.length }
  }

  return {
    pcm,
    listen,
    stop: () => {},
    close: () => {},
  }
}

function peakOf(pcm) {
  let peak = 0
  for (let index = 0; index + 1 < pcm.length; index += 2) {
    const sample = Math.abs(pcm.readInt16LE(index))
    if (sample > peak) peak = sample
  }
  return peak / 32768
}

// Records until two seconds of silence follow some speech, or until maxSeconds
// elapses. onTick receives the level and elapsed time of each finished window.
export async function recordUntilSilence({
  cwd = process.cwd(),
  signal,
  windowMs = 200,
  silenceMs = 2000,
  maxSeconds = MAX_RECORD_SECONDS,
  minSpeechPeak = 0.02,
  onTick,
  runtimeDir,
} = {}) {
  const recorder = openRecorder({ cwd, runtimeDir, signal })
  const startedAt = Date.now()
  let heardSpeech = false
  let quietMs = 0
  let peak = 0
  while (recorder.pcm.seconds < maxSeconds) {
    signal?.throwIfAborted()
    const window = await recorder.listen(windowMs)
    if (window.stderr !== undefined) {
      throw new Error(`The microphone stopped responding${window.stderr ? `: ${window.stderr}` : "."}`)
    }
    if (window.peak >= minSpeechPeak) {
      heardSpeech = true
      quietMs = 0
      peak = Math.max(peak, window.peak)
    } else if (heardSpeech) {
      quietMs += windowMs
    }
    onTick?.({ seconds: recorder.pcm.seconds, peak, heardSpeech, quietMs, elapsedMs: Date.now() - startedAt })
    if (heardSpeech && quietMs >= silenceMs) break
  }
  return { pcm: recorder.pcm, heardSpeech, peak }
}

export async function transcribeRecording(
  { seconds = DEFAULT_RECORD_SECONDS, model } = {},
  { cwd = process.cwd(), signal } = {},
) {
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_RECORD_SECONDS) {
    throw new Error(`Recording duration must be between 1 and ${MAX_RECORD_SECONDS} seconds.`)
  }

  const bin = process.env.WHISPER_BIN
  const whisper = bin
    ? findExecutable(bin, cwd)
    : findExecutable("whisper-cli", cwd) ?? findExecutable("whisper-cpp", cwd)
  if (!whisper) throw new Error(`Whisper executable not found (${bin || "whisper-cli"}).`)

  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  const defaultModel = join(dataHome, "whisper.cpp", "models", "ggml-base.en-q5_1.bin")
  const modelPath = resolve(cwd, model ?? (process.env.WHISPER_MODEL || defaultModel))
  if (!(await statIfPresent(modelPath))?.isFile()) {
    throw new Error(`Whisper model not found at ${modelPath}. Set WHISPER_MODEL to a local model file.`)
  }

  const dir = await mkdtemp(join(tmpdir(), "local-voice-"))
  try {
    const wav = join(dir, "speech.wav")
    await record(wav, seconds, { cwd, signal })
    const output = join(dir, "speech")
    const result = await start(whisper, ["-m", modelPath, "-f", wav, "-otxt", "-of", output], { cwd, signal }).closed
    if (result.code !== 0) {
      throw new Error(`Whisper transcription failed (${result.stderr || `exit ${result.code}`}).`)
    }
    const text = (await readFile(`${output}.txt`, "utf8")).trim()
    const level = await describeLevel(wav, cwd)
    if (!text) throw new Error(`Whisper returned an empty transcript${level}.`)
    return { text, level }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Keeps the original contract: the transcript as a string.
export async function recordAndTranscribe(input = {}, options = {}) {
  const { text } = await transcribeRecording(input, options)
  return text
}

// Transcribes already-recorded PCM, using the same whisper setup as above.
export async function transcribePcm(pcm, { cwd = process.cwd(), model, signal } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "local-dictation-"))
  try {
    const wav = join(dir, "speech.wav")
    const seconds = await pcm.write(wav)
    if (seconds < 0.2) return ""
    const whisper = findExecutable(process.env.WHISPER_BIN || "whisper-cli", cwd) ?? findExecutable("whisper-cpp", cwd)
    if (!whisper) throw new Error("Whisper executable not found (whisper-cli).")
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
    const modelPath = resolve(cwd, model ?? (process.env.WHISPER_MODEL || join(dataHome, "whisper.cpp", "models", "ggml-base.en-q5_1.bin")))
    if (!(await statIfPresent(modelPath))?.isFile()) {
      throw new Error(`Whisper model not found at ${modelPath}. Set WHISPER_MODEL to a local model file.`)
    }
    const output = join(dir, "speech")
    // -mc 0 stops repeated segments, which clipped or noisy audio provokes.
    const result = await start(whisper, ["-m", modelPath, "-f", wav, "-otxt", "-of", output, "-mc", "0"], { cwd, signal }).closed
    if (result.code !== 0) {
      throw new Error(`Whisper transcription failed (${result.stderr || `exit ${result.code}`}).`)
    }
    return (await readFile(`${output}.txt`, "utf8")).trim()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
