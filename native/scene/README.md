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

## Save a skinned mesh

Open a verified skin and choose **导出绑定皮肤 GLB**. The standalone glTF 2.0
file contains the current face set in bind-model coordinates, stored triangle
order, up to four available UV sets, reference joint hierarchy, inverse bind
matrices and current four-byte weight vectors. The export keeps projected
axes, units and winding. It omits pose adjustments, motion, textures, shaders
and local paths. Share only the content you have permission to distribute.
For a much smaller edit-only file use **草稿交换**.

Each glTF joint node carries its physical slot in `extras.slot`. Vertex order
matches the projection. A primitive's `extras` records `sourceRevision`, `mesh`,
`faceSet`, `space` and `sourcePrimitiveView`. The latter indexes a buffer view
of little-endian u32 original index starts in triangle order. General-purpose
viewers may ignore these extra fields. Keep the draft JSON for reapplication.

The adapter binds projected positions, weights and joint slots directly to
the draft in one pass. The original mesh is shared by reference. Export visits
joints, vertices and triangles in linear time, with temporary storage for the
joint hierarchy and JSON directory plus a single output buffer capped at
24 MiB. The worker serializes access with edits. A stale reply, duplicate
active influence or unrepresentable float32 bind transform cancels export.

## Preview a motion on the mesh

1. Open the target FLVER mesh as above and choose **导出目标骨架**.
2. In the action workbench, capture the selected source animation, load that
   target skeleton and specify source and target slots plus their axis rotations.
   Use **预览映射** to check the mapping. Choose **下载网格与 CLI 动作方案**.
3. In the target mesh, load the full JSON with **动作方案**. Play, pause or
   drag the time slider. A known target root can be applied separately. A
   missing root stays unknown. Use **全图** to fit the current deformed bounds.
   Pause playback to pick a triangle or change weights. **卸下动作** restores
   the exact bind positions and retains the weight draft and its undo history.

The same JSON (up to 4 MiB of UTF-8) is accepted by
`node tools/soulforge-cli/sfcli.mjs scene retarget project.json`. The mesh
checks the rig revision, physical slots, hierarchy and reference transforms
before replacing the active motion. A different file with matching bone names
is insufficient. Motion playback and root offsets affect only the preview.

## Reproduce synthetic motion measurements

Run `cargo run --release --locked --manifest-path native/scene/Cargo.toml --example motion_cost`
for the sampler and four-lane skin kernel. For the adapter and worker, run
`npm run scene:build`, build the desktop bundles with Electron Vite, then run
`node scripts/bench-native-scene.mjs` at the repository root. Compare builds
on the same machine with an idle CPU. Both probes warm up first, print sample
percentiles and report output checksums. The Node probe checks matching pixels
and matching GLB bytes between direct and worker calls. Its MessageChannel
measurements isolate structured cloning and ownership transfer within Node. They exclude Electron
IPC, display refresh and GPU work.

Sampling uses hierarchy order and binary search within each keyed track.
The world buffers are reused only after their immutable poses expire. Keeping
additional snapshots can require additional storage. Dense FLVER vertices
address a compact bone palette directly. Each mesh pass evaluates up to four
influences per vertex and stages finite f32 positions and bounds before a
swap. Playback issues one seek at a time after the previous frame is painted
and acknowledged. A slow renderer skips intermediate times.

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
