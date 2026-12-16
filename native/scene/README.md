# Native scene workbench

This crate evaluates and stages the active scene. It never reads or writes a
game file or loads Blender. Format parsing is still the existing Bridge's
responsibility. Game file commits are outside this workbench.

From the project root, install the lockfile's existing Node dependencies.

- `npm run scene:build` builds the Node-API adapter with Rust 1.88 or newer.
- `npm run scene:test-local` uses only local synthetic projections.
- `cargo test --locked --manifest-path native/scene/Cargo.toml` checks scene
  invariants independently of Node.
- Open a Sekiro map in Electron and choose **切换到 Rust 摆放预览**. The
  optional build puts the adapter under the desktop's ordinary native resource
  directory. If it is absent the original viewport remains available.

## Offline editing

The software viewport starts with placement markers. Select a part and use
**读取原模型** to request its supported original triangles and compatible
instances. Pick handling uses the acknowledged frame, physical object key and
original triangle identity. Markers carry placement identity only. A hidden
viewport releases the frame maps but retains the session draft.

For a loose Sekiro FLVER, choose **在 Rust 中检查网格** and open a mesh slot.
The Bridge supplies a bounded projection. If the reference skeleton and
four-lane UNORM8 weights can be verified, pick a triangle and select one of its
original vertices. Transfer encoded units between active lanes, lock bones, or
rotate a receiving bone to check deformation. Returning to the reference pose
keeps weight edits. Unsupported skins remain static.

## Draft exchange

Use **草稿交换** to export JSON and review a draft on another session with the
same logical resource, layer and source revision. The session mount is local.
Review the incoming and current values, then choose **合入当前草稿** to apply
the compatible changes in one undo step. Changing the scene or bone locks
invalidates the review. Draft files are limited to 1 MiB.

- Map drafts store up to 4,096 original fields with finite f32 bit patterns.
  Signed zero is preserved. **离线副本预演** applies, verifies, restores and
  rechecks the changed fields in a disposable in-memory copy.
- Skin drafts store up to 8,192 changed weight lanes with mesh, face set,
  vertex, lane, bone and original byte. Every affected vector must still sum
  to 255. Any conflicting local change to that vertex blocks the entire import,
  including a change to another lane. Matching vectors are left untouched.
  The preview pose, skeleton names and mesh geometry stay out of this file.

Both formats describe proposed edits only. Export and import leave the game
and mod files unchanged.
