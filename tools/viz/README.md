# AzNet mesh replay viewer

`index.html` is a self-contained static page (no build step, no server, no
external libraries). Open it in a Chromium-based browser or Firefox and it
plays back a trace written by the simulator:

```
node test/sim/run.js --scenario raid-night --trace --out out/
# then drag out/raid-night.<engine>.trace.json (or .trace.js) onto the page, or use "Open file…"
```

Demos (the *Trace* drop-down) live in `demo/` as `.trace.js` wrappers so they
load from `file://`. They are generated, not committed (several MB): create
them once with `node --max-old-space-size=12000 tools/viz/make-demos.js`.
`demo/manifest.js` lists them; until they exist the drop-down says how to
make them.

## What you see

* **Social layout** – guilds are discs packed per realm and faction; friend
  (magenta) and Battle.net (violet) links are the long faint arcs between them.
* **World layout** (node traces) – one circle per yell-range neighbourhood,
  capitals in the middle; players move between them as the run plays.
* Nodes turn green when they receive the *followed* post (auto-follows the
  latest featured post, or pick one); a white flash marks the moment of arrival.
* Streaks are addon frames, coloured by channel or by frame type (the legend
  under the server-load chart is the colour key); rings are broadcasts.
* Orange / green rings mark players in a party / raid; lines tie a group together.
* Right: clients online, server deliveries per second, average client upload,
  convergence of posts / replies / votes / certs, and server deliveries stacked
  by channel or frame type. Hover the charts for values.
* Above `trace.maxNodes` players the trace is aggregated: each circle is a
  guild (or a bucket of small guilds), its green core is the share of its
  clients holding the followed post, and streaks are aggregated flows.

Message events are a sample (see `meta.msgStride` in the trace); the charts and
tiles use the full, unsampled time series.

## Controls

Play / pause (Space), speed, timeline scrubber (or click the in-canvas
timeline; ← → step), layout, colour-by, followed post, friend links toggle.

* **Save PNG** – the current frame at 1920×1080.
* **Record WebM** – restarts the replay and records the canvas until the end
  (or until you press the button again). Everything worth recording is drawn on
  the one 16:9 canvas; the HTML controls are not captured.

URL parameters: `?demo=<name>&t=<seconds>&play=1&layout=world&color=tag`.
For scripted frame export, `window.__step(ms)` advances the animation clock and
draws exactly one frame.
