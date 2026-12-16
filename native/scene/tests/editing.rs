use soulforge_scene::*;

const A: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 256,
};
const B: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 512,
};
const TX: Field = Field::Position(Axis::X);

fn source(revision: &str) -> Source {
    Source {
        mount: "mount-01".into(),
        resource: "map:m10".into(),
        revision: revision.into(),
        layer: SourceLayer::Overlay,
        outer_revision: Some(format!("outer-{revision}")),
    }
}

fn object(key: ObjectKey, x: f32) -> SceneObject {
    SceneObject {
        key,
        label: "同名柱子".into(),
        transform: Transform {
            position: [x, -0.0, 30.0],
            rotation_degrees: Some([-0.0, 58.0, 155.0]),
            scale: Some([-2.0, 1.0, -1.0]),
        },
    }
}

fn scene() -> Scene {
    Scene::open(source("msb-A"), vec![object(A, 1.0), object(B, 2.0)]).expect("unique source slots")
}

#[test]
fn identical_labels_do_not_rename_or_alias_the_draft_target() {
    let mut s = scene();
    s.select(s.stamp(), Some(B)).unwrap();
    assert_eq!(s.selection(), Some(B));
    assert_eq!(s.object(B).unwrap().transform.position[0], 2.0);
    assert!(s.set(s.stamp(), B, TX, 9.0).unwrap());
    assert_eq!(s.object(A).unwrap().transform.position[0], 1.0);
    assert_eq!(s.object(B).unwrap().transform.position[0], 9.0);
    assert_eq!(
        s.object(B).unwrap().transform.scale.unwrap(),
        [-2.0, 1.0, -1.0]
    );
    assert_eq!(
        s.object(B).unwrap().transform.rotation_degrees.unwrap()[0].to_bits(),
        (-0.0f32).to_bits()
    );
    assert_eq!(
        s.draft_changes(),
        [Change {
            key: B,
            field: TX,
            before: 2.0f32.to_bits(),
            after: 9.0f32.to_bits()
        }]
    );
}

#[test]
fn display_equal_negative_and_positive_zero_are_distinct_encoded_edits() {
    let mut s = scene();
    assert!(!s.set(s.stamp(), A, Field::Position(Axis::Y), -0.0).unwrap());
    assert!(s.set(s.stamp(), A, Field::Position(Axis::Y), 0.0).unwrap());
    let [change]: [Change; 1] = s.draft_changes().try_into().unwrap();
    assert_eq!(change.before, 0x80000000);
    assert_eq!(change.after, 0);
}

#[test]
fn invalid_values_missing_slots_and_missing_scale_never_create_a_draft() {
    let mut region = object(
        ObjectKey {
            family: Family::Region,
            offset: 256,
        },
        7.0,
    );
    region.transform.scale = None;
    let key = region.key;
    let mut s = Scene::open(source("msb-A"), vec![object(A, 1.0), region]).unwrap();
    let v = s.stamp();
    assert_eq!(
        s.set(v, A, TX, f32::INFINITY),
        Err(SceneError::InvalidNumber)
    );
    assert_eq!(
        s.set(v, key, Field::Scale(Axis::X), 1.0),
        Err(SceneError::UnsupportedField)
    );
    assert_eq!(s.set(v, B, TX, 9.0), Err(SceneError::MissingObject));
    assert_eq!(s.stamp(), v);
    assert!(s.draft_changes().is_empty());
}

#[test]
fn two_objects_cannot_share_one_family_and_physical_slot() {
    assert_eq!(
        Scene::open(source("msb-A"), vec![object(A, 1.0), object(A, 4.0)]).err(),
        Some(SceneError::DuplicateObject)
    );
}

#[test]
fn old_scene_stamps_cannot_mutate_a_reopened_source_or_different_scene() {
    let mut first = scene();
    let mut second = scene();
    let old = first.stamp();
    assert_eq!(second.set(old, B, TX, 4.0), Err(SceneError::StaleState));
    first.select(old, Some(B)).unwrap();
    let active = first.stamp();
    first
        .replace_source(active, source("msb-B"), vec![object(B, 12.0)])
        .unwrap();
    assert_eq!(first.source(), &source("msb-B"));
    assert_eq!(first.selection(), None);
    assert_eq!(first.set(active, B, TX, 5.0), Err(SceneError::StaleState));
    assert_eq!(first.object(B).unwrap().transform.position[0], 12.0);
}

#[test]
fn replacing_with_a_new_revision_does_not_discard_unsaved_changes() {
    let mut s = scene();
    s.set(s.stamp(), B, TX, 9.0).unwrap();
    assert_eq!(
        s.replace_source(s.stamp(), source("msb-B"), vec![object(B, 12.0)]),
        Err(SceneError::DraftPending)
    );
    assert_eq!(s.source(), &source("msb-A"));
    assert_eq!(s.object(B).unwrap().transform.position[0], 9.0);
}

#[test]
fn undo_and_redo_return_exact_prior_value_and_reject_old_view_state() {
    let mut s = scene();
    s.set(s.stamp(), B, TX, 9.0).unwrap();
    let serial_nine = s.stamp();
    s.set(serial_nine, B, TX, 11.0).unwrap();
    assert_eq!(s.undo(serial_nine), Err(SceneError::StaleState));
    assert!(s.undo(s.stamp()).unwrap());
    assert_eq!(s.object(B).unwrap().transform.position[0], 9.0);
    assert!(s.undo(s.stamp()).unwrap());
    assert!(s.draft_changes().is_empty());
    assert!(s.redo(s.stamp()).unwrap());
    assert_eq!(s.object(B).unwrap().transform.position[0], 9.0);
    assert!(s.set(s.stamp(), B, TX, 7.0).unwrap());
    assert!(!s.redo(s.stamp()).unwrap());
    assert_eq!(s.draft_changes()[0].before, 2.0f32.to_bits());
}
