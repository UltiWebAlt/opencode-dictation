import { Plugin } from "@opencode/plugin/tui"

import {
  MAX_RECORD_SECONDS,
  recordUntilSilence,
  transcribePcm,
} from "./voice-input.mjs"

const SILENCE_MS = 2000
const WINDOW_MS = 200

// The prompt composer is an OpenTUI editor. The plugin API has no composer
// method, so this reads the focused editor the way OpenCode's own prompt
// plugins do and appends text through insertText.
function focusedPrompt(renderer) {
  const editor = renderer.currentFocusedEditor
  if (!editor || typeof editor.insertText !== "function" || typeof editor.plainText !== "string") return
  if (editor.traits?.owner !== "opencode" || editor.traits.role !== "prompt") return
  return editor
}

export default Plugin.define({
  id: "dictation.tui",
  setup(context) {
    let recording = false

    async function dictate() {
      if (recording) {
        context.ui.toast.show({ message: "Already recording", variant: "warning" })
        return
      }
      const editor = focusedPrompt(context.renderer)
      if (!editor) {
        context.ui.toast.show({ message: "Focus the prompt to dictate", variant: "warning" })
        return
      }
      const location = context.location ?? context.data.location?.default?.()
      const cwd = location?.directory
      // The TUI and the recorder can disagree about the PipeWire socket:
      // resolve the user's runtime directory here, where both are visible.
      const runtimeDir = process.env.PIPEWIRE_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR

      recording = true
      context.ui.toast.show({ message: "Listening… stops after 2s of silence", duration: 2000 })
      try {
        const { pcm, heardSpeech } = await recordUntilSilence({
          cwd,
          runtimeDir,
          windowMs: WINDOW_MS,
          silenceMs: SILENCE_MS,
          maxSeconds: MAX_RECORD_SECONDS,
          onTick: ({ seconds }) => {
            // Each toast replaces the previous one, so this reads as one live indicator.
            context.ui.toast.show({ message: `Listening… ${seconds.toFixed(1)}s`, duration: WINDOW_MS * 2 })
          },
        })
        if (!heardSpeech) {
          context.ui.toast.show({ message: "No speech detected", variant: "warning" })
          return
        }
        const text = await transcribePcm(pcm, { cwd })
        if (!text) {
          context.ui.toast.show({ message: "Transcript was empty", variant: "warning" })
          return
        }
        const current = focusedPrompt(context.renderer)
        if (!current) {
          context.ui.toast.show({ message: `Transcript: ${text}`, variant: "info", duration: 8000 })
          return
        }
        const separator = current.plainText.trim() === "" ? "" : " "
        current.insertText(`${separator}${text}`)
        context.ui.toast.show({ message: "Inserted transcript", variant: "success" })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        context.ui.toast.show({ message, variant: "error" })
      } finally {
        recording = false
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "dictation.record",
          title: "Dictate into the prompt",
          group: "Dictation",
          // OpenCode has no space-separated chords: comma lists alternatives and
          // multi-key sequences go through the leader key (default ctrl+x), so
          // "<leader>d" is the "ctrl+x d" chord. super+shift+d is a direct chord
          // for terminals that report it. Avoid ctrl+shift+d: delete-line owns it.
          bind: "<leader>d,super+shift+d",
          palette: true,
          slash: { name: "dictate" },
          enabled: () => !recording,
          run: dictate,
        },
      ],
      bindings: ["dictation.record"],
    }))
  },
})
