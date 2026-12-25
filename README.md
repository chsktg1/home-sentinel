# home-sentinel

Watches a USB webcam, records an event when something moves, and shows the events on a dashboard that only this machine can open. No cloud, accounts, subscriptions or telemetry.

This is a prototype for evaluation, not a security product.

## Quick start

You need Node.js 20.15 or newer. No camera or ffmpeg is needed for this part.

```sh
npm install            # needs the internet once, for the TypeScript compiler
npm run build
npm test
node dist/src/cli.js ingest-test
npm start              # then open http://127.0.0.1:8477
```

`ingest-test` runs 20 seconds of generated frames through the real pipeline and saves two sample events.

## Commands

Run these as `node dist/src/cli.js <command>`.

| Command | What it does |
| --- | --- |
| `ingest-test [--export-frames <dir>]` | Runs generated frames through detection and storage |
| `watch` | Watches the webcam until Ctrl+C |
| `watch --input <file or folder>` | Reads a video file or a folder of frames |
| `events list [--limit <n>] [--json]` | Lists events, newest first |
| `cleanup` or `cleanup --dry-run` | Shows what retention would delete, and deletes nothing |
| `cleanup --apply` | Deletes it |
| `serve [--port <n>]` | Starts the dashboard and `/health` |

Every command accepts `--config <file>` and `--data-dir <dir>`. Exit codes: 0 success, 1 runtime failure, 2 wrong usage or config.

Folders of 8-bit PNG, PGM or PPM frames work without ffmpeg. JPEG, BMP, WebP, unusual PNGs and all video files need it.

## Tests

`npm test` builds the app and runs the tests with Node's own test runner. They use generated frames and temporary folders, and need no camera, ffmpeg or network. The dashboard tests use the loopback address only. The live-capture tests use a small script in place of ffmpeg; they do not exercise a real camera.

## How it works

```text
webcam or video -> ffmpeg --+
                            +-> motion detection -> event store -> dashboard
folder of frames -----------+                       (data folder)   cleanup
```

| File in `src/` | Role |
| --- | --- |
| `motion.ts` | Detection logic. Pure: no files, clock or processes |
| `retention.ts` | Decides what to delete. Also pure |
| `sources.ts`, `ffmpeg.ts`, `synthetic.ts` | Produce frames |
| `pipeline.ts` | Connects source, detection, storage and hooks |
| `store.ts` | Event index and saved frames |
| `server.ts`, `../public/` | Dashboard and read-only API |
| `status.ts` | Lets `/health` report whether `watch` is alive |
| `codecs.ts` | PNG and PGM/PPM, so no image library is needed |
| `config.ts`, `cli.ts` | Settings and commands |

**Detection.** Each frame is converted to brightness and averaged in small blocks. A block has changed if its brightness moved by at least `pixelThreshold` since the previous frame. If at least `minChangedRatio` of the blocks changed, that is motion. The score is the fraction that changed. After an event, further motion is held back for `cooldownSeconds`, so continuous movement gives one event per cooldown period.

**Storage.** The data folder contains:

```text
events.jsonl                         one JSON event per line
frames/2026-01-31/<id>-trigger.png   the frame that triggered the event
frames/2026-01-31/<id>-previous.png  the frame just before it
watch-status.json                    watcher heartbeat
```

JSONL was chosen over SQLite because Node 20 has no built-in SQLite and JSONL needs no native package. Frame paths are relative, so the folder can move to another drive. For video files, `timestamp` is when the event was recorded and `sourceOffsetMs` is the position in the video.

**Health.** `/health` returns 200 when the event store is readable and 503 when it is not. A 200 does not mean the camera is working: check `watcher.state`, which is `running`, `stopped`, `failed`, `not-responding` or `never-started`.

## Configuration

Copy `config.example.json` to `home-sentinel.config.json`. The app reads that file from the current folder, or the one given with `--config`. Unknown or invalid settings are rejected. The sample contains the defaults, and you can leave out anything you do not change.

| Option | Default | Meaning |
| --- | --- | --- |
| `dataDir` | `./data` | Where events are stored. Relative paths start at the config file |
| `capture.ffmpegPath` | `ffmpeg` | ffmpeg program to run |
| `capture.width`, `capture.height` | 640, 360 | Size of video and webcam frames. The picture is padded, not stretched |
| `capture.fps` | 2 | Frames checked per second. Also the assumed rate of a frame folder |
| `webcam.device` | `/dev/video0` | Camera. On macOS use an index such as `0`, on Windows the camera's name |
| `webcam.warmupFrames` | 6 | Frames skipped at start while exposure settles |
| `webcam.stallTimeoutSeconds` | 20 | `watch` stops with an error if no data arrives for this long |
| `motion.pixelThreshold` | 25 | Brightness change (1-255) that counts. Raise it if noise triggers events |
| `motion.minChangedRatio` | 0.01 | Fraction of the frame that must change. Raise it to ignore small things |
| `motion.cooldownSeconds` | 10 | Minimum time between events |
| `motion.blockSize` | 4 | Averaging block in pixels. Larger ignores more noise and detail |
| `retention.maxDays` | 14 | Events older than this are deleted |
| `retention.maxGB` | 50 | The oldest events are deleted above this size (1 GB = 10^9 bytes) |
| `retention.enforceWhileWatching` | `false` | If `true`, `watch` applies retention at start and every hour |
| `server.host` | `127.0.0.1` | Address of the dashboard |
| `server.port` | 8477 | Port of the dashboard |
| `server.allowNonLoopback` | `false` | Must be `true` before `host` may be anything but this machine |
| `server.allowedHosts` | `[]` | Extra host names the dashboard answers to, for VPN use |

Nothing is deleted automatically until you run `cleanup --apply` or set `enforceWhileWatching` to `true`. Without one of these, the drive will eventually fill up.

## Running on a Linux mini PC

These steps assume Debian or Ubuntu. They have not been run on real hardware.

**1. Install the tools.** If your distribution's Node.js is older than 20.15, install a current LTS release from [nodejs.org](https://nodejs.org/en/download).

```sh
sudo apt install ffmpeg v4l-utils nodejs npm
node --version
```

**2. Mount the SSD.** Find its UUID with `lsblk -f`. If the drive is new and has no filesystem, create one first; formatting erases the drive, so check the device name. Then add a line to `/etc/fstab`:

```text
UUID=<your-uuid>  /mnt/sentinel  ext4  defaults,nofail,noatime  0  2
```

```sh
sudo mkdir -p /mnt/sentinel
sudo systemctl daemon-reload
sudo mount /mnt/sentinel
```

**3. Install the app.** Run this from the unzipped folder.

```sh
sudo useradd --system --no-create-home --groups video sentinel
sudo install -d -o sentinel -g sentinel -m 700 /mnt/sentinel/data
npm install && npm run build
sudo cp -r . /opt/home-sentinel
sudo cp config.example.json /opt/home-sentinel/home-sentinel.config.json
```

In `/opt/home-sentinel/home-sentinel.config.json`, set `dataDir` to `/mnt/sentinel/data`.

**4. Try the camera.**

```sh
v4l2-ctl --list-devices
cd /opt/home-sentinel
sudo -u sentinel node dist/src/cli.js watch
```

One camera often shows up as several `/dev/video*` devices, and only some of them deliver pictures. If you have more than one camera, use the stable name under `/dev/v4l/by-id/`. Walk past, check that an event is printed, then press Ctrl+C.

**5. Run it at boot.** The service files expect Node at `/usr/bin/node`; run `command -v node` and edit them if yours is elsewhere.

```sh
sudo cp deploy/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now home-sentinel-watch home-sentinel-serve
curl http://127.0.0.1:8477/health
journalctl -u home-sentinel-watch -f
```

The watcher restarts by itself if the camera is unplugged. The services do not start without the SSD, so events are not written to the system drive by mistake.

**6. Turn on retention.** See what would be deleted, then set `retention.enforceWhileWatching` to `true` and restart the watcher.

```sh
cd /opt/home-sentinel
sudo -u sentinel node dist/src/cli.js cleanup --dry-run
sudo systemctl restart home-sentinel-watch
```

To view the dashboard from a laptop without any extra setup, use SSH: `ssh -L 8477:127.0.0.1:8477 <user>@<mini-pc>`, then open `http://127.0.0.1:8477` on the laptop.

## Privacy and remote access

- The app makes no outbound connections. The dashboard loads no outside fonts, scripts or images.
- The dashboard listens on `127.0.0.1` only, is read-only, and rejects host names it does not know. That check stops other websites from reaching it through your browser.
- **There is no login.** Anyone who can reach the port can see every event, including other users of the same machine.
- Frames are not encrypted. New files are readable only by the user running the app, but someone who takes the drive can read them. Use full-disk encryption (LUKS) if that matters.
- The camera may capture neighbours, visitors or a public path. Point it carefully and check the rules that apply to you. This app never records audio.

**Do not forward a router port to this app.** Use a VPN such as [Tailscale](https://tailscale.com/kb/1242/tailscale-serve) or WireGuard instead. With Tailscale on both the mini PC and your phone or laptop:

1. Keep `server.host` at `127.0.0.1`.
2. Add the mini PC's Tailscale name to the config, for example `"allowedHosts": ["mini-pc.example.ts.net"]`, and restart `home-sentinel-serve`.
3. Run `sudo tailscale serve --bg 8477` and open the HTTPS address it prints.

Everyone your Tailscale access rules allow to reach the mini PC can then see the dashboard, so check those rules. Do not use `tailscale funnel`, which publishes the service to the whole internet. Tailscale is a third-party service that needs an account; WireGuard and the SSH command above do not.

## Limitations

- It detects change, not people. Headlights, shadows, rain, pets, a light being switched on and infrared mode changes can all trigger events. Very slow or low-contrast movement can be missed.
- It saves two still frames per event, not video clips.
- One camera per `watch` process and data folder.
- There are no alerts, no tamper detection and no backup power. A thief can take the mini PC and the drive.
- Frame differencing covers the whole picture; there are no zones to ignore.
- The full event index is read into memory. That is fine for tens of thousands of events, but not millions.
- `maxGB` counts saved frames, not the small index file. A power cut between saving frames and saving the event can leave a stray image that cleanup does not find.
- Webcam capture is meant for Linux. The macOS and Windows arguments are included but untested.

## What to build next

1. **Tune on real footage.** Record a day from the real camera position and replay it with `watch --input` to choose thresholds.
2. **Ignore zones**, for trees and roads. A mask can be applied to the grid in `motion.ts`.
3. **Person and package detection.** Run a small local object-detection model on the trigger frame only, which keeps the load low on a cheap mini PC. A package needs more than one frame: compare the doorstep before and after a visit.
4. **Short clips** around each event, from a rolling buffer.
5. **SQLite**, once events need searching or labels.

The extension point for detection or notifications is `EventHook` in `src/pipeline.ts`. Hooks are passed to `runPipeline` in `src/cli.ts` and run after the event is saved. A failing hook is logged and does not stop recording. Frames wait while a hook runs, so slow work should go to a queue. No notifier is included.
