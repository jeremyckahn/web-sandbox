# web-sandbox

A coding agent in a disposable Linux VM, running entirely in a browser tab.
There is no backend: the machine, the agent and the model are all on your device.

- **Linux**: 32-bit Alpine under [v86](https://github.com/copy/v86), with bash, git, Python and Node.
- **Agent**: [Pi](https://pi.dev), running unmodified on Node inside the VM.
- **Model**: Gemma 4 E2B on [wllama](https://github.com/ngxson/wllama) (llama.cpp in WebAssembly, on WebGPU where available).

## Run it

You need Node 22.18 or later, and Docker to build the VM image. The image build takes several minutes.

```bash
npm install
```

```bash
npm run build:vm
```

```bash
npm run build && npm run preview
```

Each tab in the page is its own VM. "New sandbox" starts one, × destroys it and everything in it.
Exit Pi with Ctrl+D to get a plain shell, and run `pi` to go back.

The first time, the page asks before it downloads a model (3.3 GB from Hugging Face for E2B).
You can also pick Gemma 4 E4B, another GGUF address, or a GGUF file you already have.
After that the page works without a connection.

You can also install it as an app, from the install icon in Chrome's or Edge's address bar, or with "Add to Dock" in Safari.

As root on x86-64 Linux you can skip Docker with `npm run build:vm -- --native`. It needs `curl`, `npm` and `mkfs.ext4`.
`npm run build:vm -- --snapshot` keeps the disk image and only retakes the snapshot.

## How it fits together

```
 page ──────────────────────────────────────────────
  main thread          terminals (xterm.js), dialogs
   ├─ VM worker        one per sandbox: v86 + Alpine + Pi
   │     │ serial line: JSON requests and replies
   ├─ bridge.ts        answers them, model requests only
   └─ wllama workers   one model, shared by all sandboxes
```

**Starting is a restore, not a boot.** Pi takes over a minute to start on an emulated CPU.
The build does that once, runs a practice turn so that everything is loaded, and saves the machine's memory.
A new sandbox loads that snapshot and has Pi at its prompt in about a second.

**What contains the agent.** The VM has no network card, only loopback.
Its one way out is a serial line, and `LocalModel.handle` answers nothing on it but model requests.
The VM's worker also runs under a content security policy that blocks its network access.
Disk writes stay in the worker's memory, so ending the worker leaves nothing behind.

**What is kept.** The VM image and models live in the origin private file system, the app itself in a service worker cache.
Sandboxes are never saved: closing a tab or reloading the page loses their files.

## Hosting

`dist` is static files, about 180 MB with the VM image, and works from any path over HTTPS.
The model needs threads, so the page must be cross-origin isolated. The service worker adds the headers for hosts that can't,
at the cost of one automatic reload on the first visit.

### GitHub Pages

`.github/workflows/pages.yml` builds and tests every pull request, and deploys `main` to GitHub Pages.
Turn it on once under Settings > Pages by setting the source to "GitHub Actions".
The VM image is cached between runs and rebuilt only when something it is made from changes.

## Limits

- The VM is roughly 100 times slower than your computer at starting programs. Small scripts are fine, builds are not.
- Each sandbox takes 512 MB of memory or more, and the model several GB once.
- There is no way yet to copy files in or out, other than through the terminal.
- Nothing can be installed in a running sandbox. Add packages to `vm/packages.txt` and rebuild.

## Tests

```bash
npm test
```

```bash
npm run build && npm run test:e2e
```

The second one drives the built app in Chromium, without a model. Set `CHROMIUM` to your browser's path if Playwright has none installed.
