import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { PcmRecorder, recordAndTranscribe, recordUntilSilence, transcribePcm, transcribeRecording } from "../voice-input.mjs"

// These tests run serially because executable and model discovery read process.env.
async function sandbox(t) {
  const cwd = await mkdtemp(join(tmpdir(), "dictation-test-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const bin = join(cwd, "bin")
  const temp = join(cwd, "temp")
  await mkdir(bin)
  await mkdir(temp)
  for (const [key, value] of Object.entries({ PATH: bin, TMPDIR: temp, WHISPER_BIN: "", WHISPER_MODEL: "", XDG_DATA_HOME: cwd })) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    process.env[key] = value
  }
  return {
    cwd,
    temp,
    file: (name) => join(cwd, name),
    async executable(name, script) {
      const path = join(bin, name)
      await writeFile(path, `#!/bin/sh\nset -eu\n${script}\n`)
      await chmod(path, 0o755)
    },
  }
}

function audio(sample = 0) {
  const pcm = new PcmRecorder()
  const window = Buffer.alloc(6400) // 200 ms at 16 kHz, mono signed 16-bit
  for (let i = 0; i < window.length; i += 2) window.writeInt16LE(sample, i)
  pcm.append(window)
  return pcm
}

const whisper = `
while [ "$#" -gt 0 ]; do
  case "$1" in
    -m) model=$2; shift ;;
    -f) input=$2; shift ;;
    -of) output=$2; shift ;;
    -otxt) text_output=1 ;;
  esac
  shift
done
[ -f "$model" ] && [ -s "$input" ] && [ "$text_output" = 1 ] || exit 1
/bin/cp "$input" received.wav
printf '  spoken words\\n' > "$output.txt"
`

async function modelFixture(s) {
  await writeFile(s.file("model.bin"), "test model placeholder")
  return "model.bin"
}

function capture(s, options = {}) {
  return recordUntilSilence({ cwd: s.cwd, windowMs: 1000, maxSeconds: 1, signal: AbortSignal.timeout(5000), ...options })
}

test("PcmRecorder writes mono 16 kHz PCM with a WAV header and preserves chunk order", async (t) => {
  const s = await sandbox(t)
  const pcm = new PcmRecorder()
  const first = Buffer.from([1, 2, 3, 4])
  const second = Buffer.from([5, 6])
  pcm.append(first)
  pcm.append(second)

  const path = s.file("speech.wav")
  assert.equal(pcm.bytes, 6)
  assert.equal(await pcm.write(path), 6 / 32000)
  const wav = await readFile(path)
  assert.equal(wav.toString("ascii", 0, 4), "RIFF")
  assert.equal(wav.readUInt32LE(4), wav.length - 8)
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ")
  assert.equal(wav.readUInt32LE(16), 16)
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(28), 32000)
  assert.equal(wav.readUInt16LE(32), 2)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.toString("ascii", 36, 40), "data")
  assert.equal(wav.readUInt32LE(40), 6)
  assert.deepEqual(wav.subarray(44), Buffer.concat([first, second]))
})

test("recordUntilSilence ignores leading silence and resets the quiet timer when speech resumes", async (t) => {
  const s = await sandbox(t)
  const silent = audio().buffer().subarray(44)
  const speech = audio(-16384).buffer().subarray(44)
  const windows = [silent, speech, silent, speech, silent, silent]
  await Promise.all(windows.map((pcm, i) => writeFile(s.file(`window-${i}.pcm`), pcm)))
  await s.executable("pw-record", `
    i=0
    if [ -f next ]; then read -r i < next; fi
    printf '%s\\n' "$((i + 1))" > next
    exec /bin/cat "window-$i.pcm"
  `)

  const ticks = []
  const result = await capture(s, { maxSeconds: 2, silenceMs: 2000, onTick: (tick) => ticks.push(tick) })
  assert.equal(result.heardSpeech, true)
  assert.equal(result.peak, 0.5)
  assert.deepEqual(ticks.map(({ heardSpeech }) => heardSpeech), [false, true, true, true, true, true])
  assert.deepEqual(ticks.map(({ quietMs }) => quietMs), [0, 0, 1000, 0, 1000, 2000])
  assert.deepEqual(result.pcm.buffer().subarray(44), Buffer.concat(windows))
})

test("recordUntilSilence reaches the audio duration cap without reporting speech on silent input", async (t) => {
  const s = await sandbox(t)
  await writeFile(s.file("silence.pcm"), Buffer.alloc(6400))
  await s.executable("pw-record", `exec /bin/cat silence.pcm`)
  const result = await capture(s, { maxSeconds: 0.5, silenceMs: 1000 })
  assert.equal(result.heardSpeech, false)
  assert.equal(result.peak, 0)
  assert.equal(result.pcm.seconds, 0.6)
})

test("recordUntilSilence prefers PipeWire and forwards the runtime directory", async (t) => {
  const s = await sandbox(t)
  await writeFile(s.file("audio.pcm"), audio(16384).buffer().subarray(44))
  await s.executable("pw-record", `
    [ "$PIPEWIRE_RUNTIME_DIR" = "$PWD/runtime" ] || exit 1
    [ "$1" = --raw ] || exit 1
    exec /bin/cat audio.pcm
  `)
  await s.executable("arecord", `exit 1`)
  const result = await capture(s, { runtimeDir: s.file("runtime"), maxSeconds: 0.2 })
  assert.equal(result.peak, 0.5)
})

test("recordUntilSilence explains when no recorder is available", async (t) => {
  const s = await sandbox(t)
  await assert.rejects(capture(s), /No microphone recorder found/)
})

test("recordUntilSilence includes recorder stderr in its error", async (t) => {
  const s = await sandbox(t)
  await s.executable("pw-record", `printf 'device busy\\n' >&2; exit 1`)
  await assert.rejects(capture(s), /The microphone stopped responding: device busy/)
})

test("transcribePcm skips Whisper for recordings under 200 ms", async (t) => {
  const s = await sandbox(t)
  assert.equal(await transcribePcm(new PcmRecorder(), { cwd: s.cwd }), "")
  assert.deepEqual(await readdir(s.temp), [])
})

test("transcribePcm falls back to whisper-cpp, trims output, and cleans up the WAV", async (t) => {
  const s = await sandbox(t)
  const model = await modelFixture(s)
  await s.executable("whisper-cpp", whisper)
  const pcm = audio(16384)
  assert.equal(await transcribePcm(pcm, { cwd: s.cwd, model }), "spoken words")
  assert.deepEqual(await readFile(s.file("received.wav")), pcm.buffer())
  assert.deepEqual(await readdir(s.temp), [])
})

test("transcribePcm explains when Whisper is missing", async (t) => {
  const s = await sandbox(t)
  await assert.rejects(transcribePcm(audio(), { cwd: s.cwd }), /Whisper executable not found/)
})

test("transcribePcm explains when the model is missing", async (t) => {
  const s = await sandbox(t)
  await s.executable("whisper-cli", `exit 1`)
  await assert.rejects(transcribePcm(audio(), { cwd: s.cwd, model: "missing.bin" }), /Whisper model not found.*missing\.bin/)
})

test("transcribePcm reports Whisper stderr and cleans up after failure", async (t) => {
  const s = await sandbox(t)
  const model = await modelFixture(s)
  await s.executable("whisper-cli", `printf 'inference failed' >&2; exit 2`)
  await assert.rejects(transcribePcm(audio(), { cwd: s.cwd, model }), /Whisper transcription failed \(inference failed\)/)
  assert.deepEqual(await readdir(s.temp), [])
})

test("transcribeRecording rejects invalid durations before starting any executable", async (t) => {
  const s = await sandbox(t)
  for (const seconds of [0, 0.5, 121, NaN, Infinity]) {
    await assert.rejects(transcribeRecording({ seconds }, { cwd: s.cwd }), /between 1 and 120 seconds/)
  }
})

test("recordAndTranscribe falls back to ALSA when PipeWire fails and returns the transcript", async (t) => {
  const s = await sandbox(t)
  const model = await modelFixture(s)
  const wav = audio().buffer()
  await writeFile(s.file("fixture.wav"), wav)
  await s.executable("pw-record", `exit 1`)
  await s.executable("arecord", `for output do :; done\nexec /bin/cp fixture.wav "$output"`)
  await s.executable("whisper-cli", whisper)
  assert.equal(await recordAndTranscribe({ seconds: 1, model }, { cwd: s.cwd }), "spoken words")
  assert.deepEqual(await readFile(s.file("received.wav")), wav)
  assert.deepEqual(await readdir(s.temp), [])
})

test("transcribeRecording reports input levels when Whisper returns an empty transcript", async (t) => {
  const s = await sandbox(t)
  const model = await modelFixture(s)
  await writeFile(s.file("fixture.wav"), audio().buffer())
  await s.executable("pw-record", `for output do :; done\nexec /bin/cp fixture.wav "$output"`)
  await s.executable("whisper-cli", `${whisper}\n: > "$output.txt"`)
  await s.executable("ffmpeg", `printf 'max_volume: -91.0 dB\\nmean_volume: -94.0 dB\\n' >&2`)
  await assert.rejects(
    transcribeRecording({ seconds: 1, model }, { cwd: s.cwd }),
    /Whisper returned an empty transcript \(input peak -91\.0 dB, mean -94\.0 dB\)/,
  )
  assert.deepEqual(await readdir(s.temp), [])
})
