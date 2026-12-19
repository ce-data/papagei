# Papagei

**Live transcription and translation for Nextcloud Talk.**

Papagei is a desktop app that joins a Nextcloud Talk call as its own participant, writes down what is said while
it is said, optionally translates it, and shows the text to everyone in the call as its own video. After the call
it gives you the transcript and, if you want, a summary.

It is made for Nextcloud Talk. Other meeting systems (Microsoft Teams, Google Meet) are an idea for later, not
part of the app today.

Windows x64, interface in English, German, French and Italian. By [ce-data](https://ce-data.de/).

![The captions as the participants see them in the Talk call, here with two fixed languages: German on the left, English on the right, whoever speaks](docs/call-captions.png)

![The main window during a call: every line in German (text 1) and English (text 2)](docs/main.png)

## What it does

- **Joins by link.** Paste the link of the call; Papagei joins as a guest under a name you choose (default
  "Papagei [Bot]"). It asks for the password of a protected room. No Nextcloud account is needed to listen.
- **Live captions in the call.** The text appears as the bot's screen share, its camera picture, both, or not at
  all. Text 1 and text 2 side by side or one above the other, each speaker in their own colour with their Talk name.
  Text size and output can be changed during the call.
- **Speech recognition on your computer or in the cloud.** Local models are downloaded on demand (default:
  Parakeet Ultra) and run on the processor or the graphics card; nothing leaves the computer. Or any
  OpenAI-compatible transcription service.
- **Translation, optional.** Through TensorX, Anthropic Claude, OpenAI, a local service (Ollama, LM Studio), a
  custom address, or a small model Papagei runs itself.
- **Two texts, your choice.** Text 1 is what was said, text 2 its translation. Or give both a fixed language, for
  example German and English: every line then stands in both languages, whichever of them was spoken, so
  each side of a mixed meeting can read along.
- **Live text in the chat, optional.** Original, translation or both, written into the room's chat as the call
  goes on.
- **Pause.** While paused nothing is transcribed or translated, and the bot's video says so.
- **Transcript.** Save it as text or Markdown, copy it, or post it into the room's chat as a file, by button,
  automatically when the call ends, or after asking you.
- **Summary, optional.** Participants, a short summary, decisions, tasks and open questions, written by a model
  Papagei runs itself or by a cloud service, with instructions you can edit.
- **Consent notice.** When it joins, the bot's video tells the participants that the call is being transcribed,
  and how.

## More pictures

| The bot while paused | Speech models |
|---|---|
| ![Pause screen in the call](docs/call-paused.png) | ![Settings: speech recognition models](docs/settings-speech.png) |

## Install

Run `Papagei-<version>-setup.exe`. The setup asks whether to install for all users (administrator rights) or only
for you. Settings and downloaded models are kept in `%APPDATA%\Papagei`.

On first start, choose a speech model under *Settings > Transcription* and download it, or enter a cloud service.
Papagei tells you what is missing before it joins a call.

## How it works

```
call window (hidden Chromium page)
  src/call-preload.js, injected before any page script
    - camera and screen share = caption canvas, microphone = silence (no real device is ever opened)
    - every incoming audio track -> 16 kHz mono PCM -> main process
main process (src/main.js)
  per speaker: voice activity detection -> utterances -> speech engine -> interim + final text   (src/stt.js)
  final text -> optional translation                                                             (src/translate.js)
  captions -> main window + caption canvas in the call + optionally the chat
```

- **Speech engines:** local GGUF models through `transcribe-cpp` (the engine of the
  [Handy](https://github.com/cjpais/Handy) app; processor or Vulkan graphics card). The model list is Handy's
  curated catalog (`src/catalog.json`, rebuilt with `scripts/update-catalog.js`), downloaded on demand, pinned by
  revision, size and SHA-256. `sherpa-onnx-node` provides the voice activity detection (silero). Or any
  OpenAI-compatible `/audio/transcriptions` service.
- **Speakers:** Talk delivers each participant as a separate audio track, so no speaker recognition is needed.
  Names come from the signalling; a participant without a name is "Speaker 1", "Speaker 2".
- **Keys and logins** (cloud services, Nextcloud accounts): one per provider or server, stored encrypted with
  Windows DPAPI (`safeStorage`) in `%APPDATA%\Papagei\settings.json`. A key is only sent to its own service.

## How the bot joins a call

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

## Transcript and chat

The transcript can be saved as text (`.txt`) or Markdown (`.md`), copied to the clipboard as Markdown, and sent
as a file into the chat of the Talk room. A translation that says the same as the original is left out.

Talk has no file upload for guests, so sending a file needs a Nextcloud account that is a member of the
conversation (*Settings > General*): one account per Nextcloud server, added through Nextcloud's sign-in in the
browser (login flow v2, which issues an app password; the sign-in link can also be copied to open it in another
browser) or by hand. The file is uploaded to the Talk folder of that account and shared with the room
(`src/talk-chat.js`). Without an account for the server of the call, Papagei offers to sign in or to open the room
in the browser with the transcript on the clipboard as a file, to paste it by hand.

The live text is posted by the bot under its own name as the guest it is, one message per speaker turn and at the
latest every 20 seconds. It announces this in the chat when it starts, and the notice in the video says so too.

## Translation on the computer

*Settings > Translation > "In Papagei itself"* translates without any service: a small translation model run by
[llama.cpp](https://github.com/ggml-org/llama.cpp)'s server as a child process for the length of the call
(`src/local-llm.js`; 127.0.0.1 only, free port, random key). The server is part of the build; only the model is
downloaded on demand, checksum pinned. Models: Hy-MT3 1.8B (default, 1.3 GB), Hy-MT3 7B (5.1 GB, best wording,
wants a graphics card), TranslateGemma 4B (2.5 GB). With a graphics card a sentence takes about 0.1 s, on the
processor alone 0.8 to 2.2 s (measured on a fast desktop).

## Summary of a call

*Settings > Summary* switches it on (off by default): provider and model as for translation, the language, and
the instructions the model gets (`src/summary.js` holds the default; `{language}` and `{transcript}` are
placeholders). The summary shows on its own tab of the main screen, made automatically when the call ends or by
the button there; copying, saving and posting then ask for transcript, summary or both. A long call is summarised
in parts that are merged afterwards.

Models Papagei can run itself for this: Gemma 4 E4B (default, 4.6 GB, also without a graphics card), Gemma 4 12B
(7.2 GB, graphics card with 12 GB), Qwen3.8 27B (19.4 GB, graphics card with 24 GB).

## Run from source

```bash
npm install --ignore-scripts          # then once: node node_modules/electron/install.js
npm run fetch:llama                   # only for translation and summary on the computer
npm start
```

Environment for tests: `PAPAGEI_AUTOSTART_URL` (join at once), `PAPAGEI_STOP_AFTER` (leave after so many
seconds), `PAPAGEI_SET` (settings as JSON for this run), `PAPAGEI_USER_DATA` (another settings folder),
`PAPAGEI_TRANSCRIPT_LOG` (append final segments to a TSV file), `PAPAGEI_PAGE_CONSOLE=1` (print the call page's
console), `PAPAGEI_API_KEY` (key for this run instead of the stored one).

`node test/stt-wav.js <16k-mono.wav> [parakeet-v3|cohere-transcribe|cloud] [--realtime]` runs a WAV through the
same pipeline without a call. `npm run test:i18n` checks that all four languages have the same texts.

## Build (Windows)

`npm run build` packages the app with `@electron/packager` into `dist/<version>/Papagei-win32-x64/`; it first
fetches llama.cpp's server into `vendor/llama.cpp`, checksum pinned. Sign `Papagei.exe` before handing the folder
out. Speech, translation and summary models are not included; the app downloads the chosen model on first use.

`npm run installer` (after the build and after signing `Papagei.exe`) makes `dist/<version>/Papagei-<version>-setup.exe`
with [Inno Setup](https://jrsoftware.org/isinfo.php) 6.7 or later (`installer/papagei.iss`), in English, German,
French or Italian after the Windows language. Set `PAPAGEI_SIGN_SCRIPT` to a PowerShell script that signs the
files it is given, and the setup and its uninstaller are signed too.

Silent: `Papagei-<version>-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /ALLUSERS` (or `/CURRENTUSER`).
Uninstalling keeps settings and models unless you say otherwise.

## Third-party code (audited 2026-12-16, re-audit on every version bump)

| Package | Version | Notes |
|---|---|---|
| `electron` | 45.7.0 | installed with `--ignore-scripts`; `install.js` read (downloads the release zip from GitHub, checks it against the bundled `checksums.json`), then run by hand |
| `sherpa-onnx-node` + `sherpa-onnx-win-x64` | 2.0.4 | no install scripts, SLSA provenance, registry signatures verified; JS wrappers contain no network or process calls; native part = `sherpa-onnx.node` + onnxruntime DLLs |
| `transcribe-cpp` + `@transcribe-cpp/win32-x64-cpu-vulkan` | 0.6.0 | no install scripts; registry signatures verified; JS has no network/process calls; native DLLs byte-identical (SHA-256) to the GitHub release asset `transcribe-native-0.6.0-windows-x86_64-cpu-vulkan.tar.gz`; Authenticode status not checked |
| `koffi` (dependency of transcribe-cpp) | 3.5.0 | installed with `--ignore-scripts` (its install script only selects a prebuilt binary); loads from the prebuilt `@koromix/koffi-win32-x64` |
| `@anthropic-ai/sdk` | 1.22.0 | no install scripts, SLSA provenance, signatures verified; published by Anthropic |
| `@electron/packager` (dev, build only) | 20.3.1 | official Electron project; no install scripts, SLSA provenance, signatures verified |
| llama.cpp server (bundled binary) | b13385 | official release archive `llama-b13385-bin-win-vulkan-x64.zip`, pinned by size and SHA-256 in `src/local-llm.js`; shipped unsigned |

Models are data files (GGUF; the voice activity detection is ONNX) from Hugging Face and the sherpa-onnx GitHub
releases, each pinned by checksum.

## Thanks

Papagei was inspired by [Handy](https://github.com/cjpais/Handy), the free and open-source speech-to-text app
for the desktop: press a key, speak, and the text is typed where the cursor is, with models that run on your own
computer. Papagei uses the same speech engine and Handy's model catalog. Have a look at it.

## Not done yet

Tray icon. Other meeting systems (Microsoft Teams, Google Meet) may follow at some point; nothing is planned.

## License

MIT, see [LICENSE](LICENSE). The ce-data logo (`assets/logo-*.svg`) is a trademark of ce-data and not covered by
the MIT license; replace it in a fork. Third-party components keep their own licenses (listed in the app under
*Settings > About*); speech and language models are licensed by their respective publishers.
