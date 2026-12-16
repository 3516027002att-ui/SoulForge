use soulforge_scene::{
    Axis, Family, Field, FrozenMapDraft, ObjectKey, OfflineSandbox, RehearsalError, Scene,
    SceneObject, Source, SourceLayer, Transform, rehearse_map_draft,
};

const A: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 128,
};
const B: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 256,
};
const X: Field = Field::Position(Axis::X);
const Y: Field = Field::Position(Axis::Y);
fn scene() -> Scene {
    let source = Source {
        mount: "local-project".into(),
        resource: "map".into(),
        revision: "v1".into(),
        outer_revision: Some("outer-v1".into()),
        layer: SourceLayer::Overlay,
    };
    Scene::open(
        source,
        [A, B]
            .into_iter()
            .map(|key| SceneObject {
                key,
                label: "same label".into(),
                transform: Transform {
                    position: [-0.0, 3.0, 0.0],
                    rotation_degrees: None,
                    scale: None,
                },
            })
            .collect(),
    )
    .unwrap()
}

#[test]
fn sandbox_rehearsal_observes_new_and_restored_bits_without_consuming_the_editor_draft() {
    let mut scene = scene();
    let old = scene.stamp();
    scene.set(old, B, X, 0.0).unwrap();
    scene.set(scene.stamp(), A, Y, 9.0).unwrap();
    let result = rehearse_map_draft(&scene, scene.stamp()).unwrap();
    assert_eq!(
        [
            result.fields,
            result.applied_readback,
            result.restored_readback
        ],
        [2, 2, 2]
    );
    assert_eq!(
        scene.transform(B).unwrap().get(X).unwrap().to_bits(),
        0.0f32.to_bits()
    );
    assert_eq!(scene.draft_changes().len(), 2);
    assert!(matches!(
        rehearse_map_draft(&scene, old),
        Err(RehearsalError::Stale)
    ));
}

#[test]
fn sharing_merges_disjoint_changes_as_one_history_entry_and_preserves_local_bits() {
    let mut receiver = scene();
    receiver.set(receiver.stamp(), A, X, 0.0).unwrap();
    let local = receiver.draft_changes();
    let mut sender = scene();
    sender.set(sender.stamp(), B, Y, 9.0).unwrap();
    sender.set(sender.stamp(), A, X, 0.0).unwrap();
    sender.set(sender.stamp(), A, Y, 8.0).unwrap();
    let mut draft = FrozenMapDraft::capture(&sender, sender.stamp()).unwrap();
    assert_eq!(receiver.apply_map_draft(&draft), Err(RehearsalError::Stale));
    let before = receiver.stamp();
    // Portable drafts are rebound by the host only to the current receiver.
    draft.edit = before;
    assert_eq!(
        receiver.review_map_draft(&draft).unwrap(),
        [0, 3f32.to_bits(), 3f32.to_bits()]
    );
    assert_eq!(receiver.stamp(), before);
    assert_eq!(receiver.apply_map_draft(&draft), Ok(2));
    assert_eq!(receiver.stamp().serial, before.serial + 1);
    assert_eq!(receiver.draft_changes(), sender.draft_changes());
    let after = receiver.stamp();
    draft.edit = after;
    assert_eq!(receiver.apply_map_draft(&draft), Ok(0));
    assert_eq!(receiver.stamp(), after);
    receiver.undo(after).unwrap();
    assert_eq!(receiver.draft_changes(), local);
    draft.edit = receiver.stamp();
    draft.changes.last_mut().unwrap().before = 0;
    assert_eq!(
        receiver.apply_map_draft(&draft),
        Err(RehearsalError::Conflict)
    );
    assert_eq!(receiver.draft_changes(), local);
    assert!(receiver.redo(draft.edit).unwrap());
    assert_eq!(receiver.draft_changes(), sender.draft_changes());
}

#[test]
fn diverging_local_fields_block_the_entire_batch_even_after_review() {
    let mut receiver = scene();
    let mut sender = scene();
    sender.set(sender.stamp(), A, X, 4.0).unwrap();
    sender.set(sender.stamp(), B, Y, 9.0).unwrap();
    let mut draft = FrozenMapDraft::capture(&sender, sender.stamp()).unwrap();
    draft.edit = receiver.stamp();
    assert!(receiver.review_map_draft(&draft).is_ok());
    receiver.set(receiver.stamp(), B, Y, 8.0).unwrap();
    assert_eq!(receiver.apply_map_draft(&draft), Err(RehearsalError::Stale));
    draft.edit = receiver.stamp();
    assert_eq!(
        receiver.review_map_draft(&draft).unwrap(),
        [0x80000000, 8f32.to_bits()]
    );
    assert_eq!(
        receiver.apply_map_draft(&draft),
        Err(RehearsalError::Conflict)
    );
    assert_eq!(receiver.stamp(), draft.edit);
    assert_eq!(receiver.draft_changes().len(), 1);
    receiver.undo(receiver.stamp()).unwrap();
    assert!(!receiver.is_dirty());
}

#[test]
fn a_late_comparison_failure_changes_neither_field() {
    let mut scene = scene();
    scene.set(scene.stamp(), A, X, 4.0).unwrap();
    scene.set(scene.stamp(), B, Y, 9.0).unwrap();
    let mut draft = FrozenMapDraft::capture(&scene, scene.stamp()).unwrap();
    let mut sandbox = OfflineSandbox::from_scene(&scene, scene.stamp()).unwrap();
    draft.changes[1].before = 2.0f32.to_bits();
    assert!(matches!(
        sandbox.apply(&draft),
        Err(RehearsalError::Conflict)
    ));
    assert_eq!(sandbox.sample_bits(A, X), Some((-0.0f32).to_bits()));
    assert_eq!(sandbox.sample_bits(B, Y), Some(3.0f32.to_bits()));
    draft.changes[1] = draft.changes[0];
    assert!(matches!(
        sandbox.apply(&draft),
        Err(RehearsalError::DuplicateField)
    ));
}

#[test]
fn receipts_cannot_be_borrowed_or_replayed_and_physical_outer_versions_must_match() {
    let mut scene = scene();
    scene.set(scene.stamp(), A, X, 4.0).unwrap();
    let draft = FrozenMapDraft::capture(&scene, scene.stamp()).unwrap();
    let mut older_outer = draft.clone();
    older_outer.source.outer_revision = Some("outer-v0".into());
    let mut left = OfflineSandbox::from_scene(&scene, scene.stamp()).unwrap();
    let mut right = OfflineSandbox::from_scene(&scene, scene.stamp()).unwrap();
    assert!(matches!(
        left.apply(&older_outer),
        Err(RehearsalError::Stale)
    ));
    let receipt = left.apply(&draft).unwrap();
    let own = right.apply(&draft).unwrap();
    assert_eq!(right.revert(receipt), Err(RehearsalError::Stale));
    right.revert(own).unwrap();
    left.revert(receipt).unwrap();
    assert_eq!(left.revert(receipt), Err(RehearsalError::Stale));
    assert!(matches!(left.apply(&draft), Err(RehearsalError::Stale)));
}
