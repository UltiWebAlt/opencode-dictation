import { Plugin } from "@opencode/plugin"

// The server half exists only so OpenCode discovers the directory as one
// plugin and loads its TUI part (./tui). Dictation itself runs in the TUI.
export default Plugin.define({
  id: "dictation",
  setup() {},
})
