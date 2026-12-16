# Native scene workbench

This crate evaluates and stages the active scene. It never reads or writes a
game file or loads Blender. Format parsing is still the existing Bridge's
responsibility, and this workbench has no independent file commit path.

From the project root, install the lockfile's existing Node dependencies, then:

- `npm run scene:build` builds the Node-API adapter with Rust 1.88 or newer.
- `npm run scene:test-local` uses only local synthetic projections.
- `cargo test --locked --manifest-path native/scene/Cargo.toml` checks scene
  invariants independently of Node.
- Open a Sekiro map in Electron and choose **切换到 Rust 摆放预览**. The
  optional build puts the adapter under the desktop's ordinary native resource
  directory. If it is absent the original viewport remains available.

The placement view is a bounded software fallback using opaque position markers,
not the regular map's actual mesh or material coverage. The object directory,
drawing and property edits use the same original-slot identifiers; the frame
acknowledgment associates the displayed canvas buffer with that scene. CPU
buffer display is not a claim about GPU presentation or copy-free transport.

A field is first evaluated and encoded as a finite f32, then compared by bits.
Only approved original fields can become a draft. No operation in this view
saves to disk; ordinary legacy editing still uses its existing entry points.
A hidden viewport releases the frame maps but retains its session draft.
