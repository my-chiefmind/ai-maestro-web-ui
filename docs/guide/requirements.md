[← Back to README](../../README.md)

# Requirements

- Node.js 20.19.x, or Node.js 22.12 or newer
- `@mychiefmind/ai-maestro` `>=0.6.21 <0.7` (a runtime peer dependency). A new Maestro Hub folder lists it in
  its `package.json`; inside a project, the project installs it.

The installed Hub runtime refuses an incompatible peer at startup with instructions to update. When registering project data, capsules with a recorded kit version of 0.6.7 or newer remain supported, including 0.6.20. The Hub reads and writes their boards through its own validated runtime; registering a capsule does not update its vendored kit or its version marker.
