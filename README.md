# OpenCode Dictation

<!--toc:start-->

- [OpenCode Dictation](#opencode-dictation)
  - [Requirements](#requirements)
  - [Install](#install)
  - [Use](#use)

<!--toc:end-->

Dictate prompts into the OpenCode terminal UI. The plugin records from your
microphone, transcribes the audio locally with Whisper, and inserts the text
into the prompt so you can edit it before sending.

## Requirements

- **OpenCode v2** on Linux. Tested with OpenCode 2.4.2.
  [OpenCode plugin guide](https://opencode.ai/docs/plugins/)
- **A working microphone and a recorder on your PATH.** The plugin uses the
  first available recorder in this order — `pw-record` (PipeWire), `arecord`
  (ALSA), or `parecord` (PulseAudio).
- **whisper.cpp.** Make `whisper-cli` or `whisper-cpp` available on your PATH.
  [whisper.cpp installation guide](https://github.com/ggml-org/whisper.cpp#quick-start)
- **A local whisper.cpp model.** The default is the English
  `ggml-base.en-q5_1.bin` model.
  [Model file](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.en-q5_1.bin)

## Install

From the root of this repository, copy the three plugin files into your global
OpenCode plugin directory.

```sh
plugin_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/dictation"
mkdir -p "$plugin_dir"
install -m 644 index.ts tui.tsx voice-input.mjs "$plugin_dir/"
```

If you need the default model, download it into the directory where the plugin
looks for it.

```sh
model_dir="${XDG_DATA_HOME:-$HOME/.local/share}/whisper.cpp/models"
mkdir -p "$model_dir"
curl --fail --location \
  --output "$model_dir/ggml-base.en-q5_1.bin" \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin
```

To use an audio capable model you already have, set `WHISPER_MODEL` to its
absolute path before launching OpenCode. Set `WHISPER_BIN` the same way if your
Whisper executable lives outside your PATH or has a different name. This model
does not require a major video card and is quite efficient. It runs on CPU
unnoticeably.

## Use

1. Open the OpenCode terminal UI and focus the prompt.
2. Choose `/dictate` from the slash-command menu, or press **Ctrl+X**, release
   it, then press **D**. If you've changed OpenCode's leader key, use your
   configured leader followed by **D**.
3. Speak your prompt. After you start speaking, about two seconds of silence
   ends recording. Each recording captures up to two minutes of audio.
4. Review the inserted text. You can dictate again to append more text before
   submitting the prompt.
