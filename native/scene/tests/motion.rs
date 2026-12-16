use soulforge_scene::*;
use std::sync::Arc;

fn setup(source_length: f64, name: &str) -> Arc<Rig> {
    let mut child = LocalPose::IDENTITY;
    child.translation[0] = source_length;
    Arc::new(
        Rig::new(
            name.into(),
            vec![
                BoneSlot {
                    id: 10,
                    parent: None,
                    reference: LocalPose::IDENTITY,
                },
                BoneSlot {
                    id: 20,
                    parent: Some(10),
                    reference: child,
                },
            ],
        )
        .unwrap(),
    )
}

fn clip(rig: &Rig, root: RootTrack) -> MotionClip {
    let first = rig.local_reference(20).unwrap();
    let mut last = first;
    last.rotation = [0.0, 0.0, 1.0, 0.0];
    MotionClip::new(
        rig,
        "clip:proof".into(),
        1.0,
        vec![BoneTrack {
            bone: 20,
            keys: vec![
                MotionKey {
                    time: 0.0,
                    local: first,
                },
                MotionKey {
                    time: 1.0,
                    local: last,
                },
            ],
        }],
        TrackCoverage::MissingUsesRest,
        root,
    )
    .unwrap()
}

fn plan(source: Arc<Rig>, target: Arc<Rig>, root: RootPolicy) -> RetargetPlan {
    RetargetPlan::new(
        source,
        target,
        vec![BoneMapping {
            source: 20,
            target: 20,
            axes: [0.0, 0.0, 0.0, 1.0],
            translation_scale: None,
        }],
        root,
    )
    .unwrap()
}
fn near(actual: [f64; 3], expected: [f64; 3]) {
    for (a, b) in actual.into_iter().zip(expected) {
        assert!(
            (a - b).abs() < 1e-9,
            "actual={actual:?}, expected={expected:?}"
        );
    }
}

#[test]
fn target_proportions_survive_retarget_and_exact_terminal_time_does_not_loop() {
    let s = setup(2.0, "source-A");
    let p = plan(
        Arc::clone(&s),
        setup(5.0, "target-B"),
        RootPolicy::Copy(0.5),
    );
    let clip = clip(
        &s,
        RootTrack::Samples(vec![
            RootKey {
                time: 0.0,
                position: [0.0; 3],
            },
            RootKey {
                time: 1.0,
                position: [10.0, 0.0, 0.0],
            },
        ]),
    );
    let middle = p.sample(&clip, 0.5).unwrap();
    near(
        middle.source.world_point(20, [1.0, 0.0, 0.0]).unwrap(),
        [2.0, 1.0, 0.0],
    );
    near(
        middle.target.world_point(20, [1.0, 0.0, 0.0]).unwrap(),
        [5.0, 1.0, 0.0],
    );
    assert_eq!(middle.target_root, RootSample::Known([2.5, 0.0, 0.0]));
    let end = p.sample(&clip, 1.0).unwrap();
    near(
        end.target.world_point(20, [1.0, 0.0, 0.0]).unwrap(),
        [4.0, 0.0, 0.0],
    );
    let movement = p.foot_movement(&clip, 20, [0.0; 3], 0.0, 1.0).unwrap();
    assert!((movement.horizontal_distance - 5.0).abs() < 1e-9);
}

#[test]
fn unknown_root_remains_unknown_even_when_local_preview_can_be_sampled() {
    let s = setup(2.0, "source-A");
    let p = plan(Arc::clone(&s), setup(5.0, "target-B"), RootPolicy::InPlace);
    let clip = clip(&s, RootTrack::Unknown);
    let actual = p.sample(&clip, 0.5).unwrap();
    assert_eq!(actual.target_root, RootSample::Unknown);
    assert_eq!(
        p.foot_movement(&clip, 20, [0.0; 3], 0.0, 1.0),
        Err(RigError::RootUnknown)
    );
}

#[test]
fn rest_is_explicit_for_absent_tracks_and_clip_cannot_borrow_a_same_named_rig() {
    let s = setup(2.0, "same-revision-label");
    let unverified = MotionClip::new(
        &s,
        "partial".into(),
        1.0,
        vec![],
        TrackCoverage::Partial,
        RootTrack::Absent,
    )
    .unwrap();
    let p = plan(Arc::clone(&s), setup(5.0, "target-B"), RootPolicy::InPlace);
    assert_eq!(
        p.sample(&unverified, 0.25).err(),
        Some(RigError::UnverifiedTrack)
    );
    let impostor = setup(2.0, "same-revision-label");
    assert_eq!(
        p.sample(&clip(&impostor, RootTrack::Absent), 0.25).err(),
        Some(RigError::Stale)
    );
}
