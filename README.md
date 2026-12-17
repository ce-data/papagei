# Papagei

Desktop app (Electron) that joins a video call as its own participant, transcribes what is said live,
optionally translates it, and shows the captions as **its own video stream** in the call.
First target: Nextcloud Talk. Proof of concept, started 2026-12-16.

## How it works

```
call window (embedded Chromium, opens the normal Talk web client)
  page hook (src/call-preload.js, injected before any page script)
    - camera = caption canvas, microphone = silence (no real device is ever opened)
    - every remote audio track -> 16 kHz mono PCM -> main process
    - signaling messages -> which track belongs to which participant
main process (src/main.js)
  per speaker: VAD (silero) -> utterances -> speech engine -> interim + final text   (src/stt.js)
  final text -> optional translation (OpenAI-compatible chat API)                    (src/translate.js)
  captions -> control window + caption canvas in the call
```

- **Speech engines:** local GGUF models through `transcribe-cpp` (the engine of the Handy app; CPU or Vulkan GPU).
  The model list is Handy's curated catalog (`src/catalog.json`, rebuilt with `scripts/update-catalog.js`), downloaded
  on demand into `%APPDATA%\papagei\models`, pinned by revision, size and SHA-256. Default: Parakeet Ultra.
  `sherpa-onnx-node` only provides the voice activity detection. Or any OpenAI-compatible `/audio/transcriptions` service.
- **Translation:** TensorX, Anthropic Claude (official SDK), OpenAI, a local OpenAI-compatible service (Ollama, LM Studio) or a
  custom URL; one stored key per provider.
- **Speakers:** each participant is a separate audio track, so no speaker recognition is needed. Names come from
  the High Performance Backend signaling (join events, nick changes); without them "Sprecher 1", "Sprecher 2".
- **Joining:** the link gets `#direct-call`; the hook fills in the bot's guest name and presses the join button.
  The call window uses its own persistent session (`persist:call`), so a bot account can stay logged in.
- **Consent notice:** when the camera starts, the video shows an info screen for `noticeSeconds` first.
- **API key** (cloud speech, translation): stored encrypted with Windows DPAPI (`safeStorage`) in
  `%APPDATA%\papagei\settings.json`; `PAPAGEI_API_KEY` overrides it for one run.


## How the bot joins a Nextcloud Talk call

Two ways, chosen in *Settings > General > Connection*:

- **Direct (default).** Papagei is its own Talk client. The main process joins room and call as a guest through
  Talk's HTTP API (`src/talk-direct.js`); a hidden page (`src/direct/client.js`) speaks the protocol of the Talk
  signalling server ("high-performance backend") and exchanges media with its media server through Chromium's
  WebRTC: one connection publishes the caption picture as camera, one as screen share, and one per participant
  receives their sound (video is not received). Nothing depends on Talk's web interface. Needs the
  high-performance backend; without it, and for federated rooms, Papagei falls back to the web page.
- **Through the Talk web page.** Papagei loads the normal Talk web client in a hidden browser window and operates
  it (guest name, join, camera, screen share, leave). This depends on a handful of buttons of that page; after
  joining Papagei checks that they exist and reports a missing one by name.

In both modes `src/call-preload.js` replaces camera, microphone and screen capture of the page with the caption
canvas and silence, and taps the sound of every incoming connection.

## Transcript

The transcript can be saved as text (`.txt`) or Markdown (`.md`), copied to the clipboard as Markdown, and sent
as a file into the chat of the Talk room, by button or automatically when the call ends. A translation that
says the same as the original is left out.

Talk has no file upload for guests, so sending a file needs a Nextcloud account that is a member of the
conversation (*Settings > General*): one account per Nextcloud server, added through Nextcloud's sign-in in the
browser (login flow v2, which issues an app password) or by hand. The file is uploaded to the Talk folder of
that account and shared with the room (`src/talk-chat.js`). A login is only ever sent to its own server.
Without an account for the server of the call, Papagei offers to sign in or to open the room in the browser
with the transcript on the clipboard as a file (Windows; elsewhere as text), to paste it by hand.

The live text can also be written into the room's chat (switch in the main window: original, translation or
both). The bot posts under its own name as the guest it is, one message per speaker turn and at the latest every
20 seconds, announces it in the chat when it starts, and the notice in the video says so too.

## Translation without a service (trial)

*Settings > Translation > "In Papagei itself"* translates on the computer: a small translation model run by
[llama.cpp](https://github.com/ggml-org/llama.cpp)'s server as a child process for the length of the call
(`src/local-llm.js`; 127.0.0.1 only, free port, random key). The server (about 57 MB) is part of the build:
`scripts/fetch-llama.mjs` takes it from llama.cpp's official release into `vendor/llama.cpp`, checksum pinned;
only the model is downloaded on demand, checksum pinned too. Windows x64 only for now. Models: Hy-MT3 1.8B (default, 1.3 GB), Hy-MT3 7B
(5.1 GB, best wording, wants a graphics card), TranslateGemma 4B (2.5 GB). With a graphics card a sentence takes
about 0.1 s, on the processor alone 0.8 to 2.2 s (measured on a fast desktop).

## Summary of a call

*Settings > Summary* switches it on: provider and model as for translation (a model Papagei runs itself, or a
cloud service), the language, and the instructions the model gets (`src/summary.js` holds the default; `{language}`
and `{transcript}` are placeholders). The summary shows on its own tab of the main screen, made automatically when
the call ends or by the button there; copying, saving and posting then ask for transcript, summary or both.
It lists the participants (from the call's participant list and the conversation), a short summary, decisions,
tasks and open questions. A long call is summarised in parts that are merged afterwards.

Models Papagei can run itself for this: Gemma 4 E4B (default, 4.6 GB, also without a graphics card), Gemma 4 12B
(7.2 GB, graphics card with 12 GB), Qwen3.8 27B (19.4 GB, graphics card with 24 GB).

## Run

```bash
npm install --ignore-scripts          # then once: node node_modules/electron/install.js
npm start
```

Environment for tests: `PAPAGEI_AUTOSTART_URL` (join at once), `PAPAGEI_TRANSCRIPT_LOG` (append final
segments to a TSV file), `PAPAGEI_PAGE_CONSOLE=1` (print the call page's console).

`node test/stt-wav.js <16k-mono.wav> [parakeet-v3|cohere-transcribe|cloud] [--realtime]` runs a WAV through the
same pipeline without a call.

## Third-party code (audited 2026-12-16, re-audit on every version bump)

| Package | Version | Notes |
|---|---|---|
| `electron` | 45.7.0 | installed with `--ignore-scripts`; `install.js` read (downloads the release zip from GitHub, checks it against the bundled `checksums.json`), then run by hand |
| `sherpa-onnx-node` + `sherpa-onnx-win-x64` | 2.0.4 | no install scripts, SLSA provenance, registry signatures verified; JS wrappers contain no network or process calls; native part = `sherpa-onnx.node` + onnxruntime DLLs |
| `transcribe-cpp` + `@transcribe-cpp/win32-x64-cpu-vulkan` | 0.6.0 | no install scripts; registry signatures verified; JS has no network/process calls; native DLLs byte-identical (SHA-256) to the GitHub release asset `transcribe-native-0.6.0-windows-x86_64-cpu-vulkan.tar.gz`; Authenticode status not checked |
| `koffi` (dependency of transcribe-cpp) | 3.5.0 | installed with `--ignore-scripts` (its install script only selects a prebuilt binary); loads from the prebuilt `@koromix/koffi-win32-x64` |
| `@anthropic-ai/sdk` | 1.22.0 | no install scripts, SLSA provenance, signatures verified; published by Anthropic |
| `@electron/packager` (dev, build only) | 20.3.1 | official Electron project; no install scripts, SLSA provenance, signatures verified |

Models are data files (ONNX) from Hugging Face / the sherpa-onnx GitHub releases.

## Build (Windows)

`npm run build` packages the app with `@electron/packager` into `dist/<version>/Papagei-win32-x64/` (`Papagei.exe` plus
resources, no installer); it first fetches llama.cpp's server into `vendor/llama.cpp` (see above). Sign
`Papagei.exe` before handing the folder out. Speech and translation models are not included; the app downloads
the chosen model on first use.

## License

MIT, see [LICENSE](LICENSE). The ce-data logo (`assets/logo-*.svg`) is a trademark of ce-data and not covered by
the MIT license; replace it in a fork. Third-party components keep their own licenses (listed in the app under
Einstellungen); speech models are licensed by their respective publishers.

### Installer

`npm run installer` (after the build and after signing `Papagei.exe`) makes `dist/<version>/Papagei-<version>-setup.exe`
with [Inno Setup](https://jrsoftware.org/isinfo.php) 6.7 or later (`installer/papagei.iss`). The setup asks whether
to install for all users (administrator rights, Program Files) or only for the current user (no administrator
rights), in English, German, French or Italian after the Windows language. Set `PAPAGEI_SIGN_SCRIPT` to a
PowerShell script that signs the files it is given, and the setup and its uninstaller are signed too.

Silent: `Papagei-<version>-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /ALLUSERS` (or `/CURRENTUSER`).
Settings and downloaded models are in `%APPDATA%\Papagei`; uninstalling keeps them unless you say otherwise.

## Not done yet

Tray icon, Teams / Google Meet.
