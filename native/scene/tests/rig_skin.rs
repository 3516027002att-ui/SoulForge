use soulforge_scene::*;
use std::sync::Arc;

const ROOT: u32 = 10;
const CHILD: u32 = 20;

fn local(x: f64) -> LocalPose {
    let mut pose = LocalPose::IDENTITY;
    pose.translation[0] = x;
    pose
}
fn rig() -> Arc<Rig> {
    Arc::new(
        Rig::new(
            "rig-rev-a".into(),
            vec![
                BoneSlot {
                    id: CHILD,
                    parent: Some(ROOT),
                    reference: local(10.0),
                },
                BoneSlot {
                    id: ROOT,
                    parent: None,
                    reference: local(0.0),
                },
            ],
        )
        .unwrap(),
    )
}

#[test]
fn standard_local_scale_is_applied_once_even_when_child_slots_precede_parent() {
    let mut root = local(0.0);
    root.scale = [2.0; 3];
    let rig = Rig::new(
        "standard".into(),
        vec![
            BoneSlot {
                id: 30,
                parent: Some(CHILD),
                reference: local(1.0),
            },
            BoneSlot {
                id: CHILD,
                parent: Some(ROOT),
                reference: local(1.0),
            },
            BoneSlot {
                id: ROOT,
                parent: None,
                reference: root,
            },
        ],
    )
    .unwrap();
    let position = rig
        .reference_pose()
        .world_point(30, [1.0, 0.0, 0.0])
        .unwrap();
    assert_eq!(position, [6.0, 0.0, 0.0]);
}

#[test]
fn malformed_rig_hierarchy_is_distinct_from_a_bone_at_the_origin() {
    let cycle = Rig::new(
        "cycle".into(),
        vec![
            BoneSlot {
                id: CHILD,
                parent: Some(ROOT),
                reference: local(0.0),
            },
            BoneSlot {
                id: ROOT,
                parent: Some(CHILD),
                reference: local(0.0),
            },
        ],
    );
    assert_eq!(cycle.err(), Some(RigError::Cycle));
    let missing = Rig::new(
        "missing".into(),
        vec![BoneSlot {
            id: CHILD,
            parent: Some(99),
            reference: local(0.0),
        }],
    );
    assert_eq!(missing.err(), Some(RigError::MissingBone));
}

fn vertex(slot: u32, space: VertexSpace, weights: [u8; 4]) -> SkinVertex {
    SkinVertex {
        slot,
        position: [2.0, 0.0, 0.0],
        space,
        bones: [Some(ROOT), Some(CHILD), None, None],
        weights,
    }
}

#[test]
fn already_baked_geometry_cannot_claim_bone_local_or_bind_model_semantics() {
    let r = rig();
    let posed = r.pose(&[(CHILD, local(13.0))]).unwrap();
    let mesh = SkinDraft::new(
        "asset-A".into(),
        r,
        vec![
            vertex(16, VertexSpace::BindModel, [0, 255, 0, 0]),
            vertex(25, VertexSpace::PerBoneLocal, [0, 255, 0, 0]),
        ],
    )
    .unwrap();
    let mut points = Vec::new();
    mesh.deform_into(&posed, &mut points).unwrap();
    assert_eq!(points, [(16, [5.0, 0.0, 0.0]), (25, [15.0, 0.0, 0.0])]);
    let invalid = SkinDraft::new(
        "baked-only".into(),
        rig(),
        vec![vertex(16, VertexSpace::BakedPreview, [0, 255, 0, 0])],
    );
    assert_eq!(invalid.err(), Some(RigError::UnsupportedSpace));
}

#[test]
fn weight_stroke_deduplicates_physical_vertices_and_keeps_unmodified_neighbor_bytes() {
    let mut mesh = SkinDraft::new(
        "skin-A".into(),
        rig(),
        vec![
            vertex(16, VertexSpace::BindModel, [100, 155, 0, 0]),
            vertex(25, VertexSpace::BindModel, [80, 175, 0, 0]),
        ],
    )
    .unwrap();
    let stamp = mesh.stamp();
    mesh.transfer(stamp, &[16, 16], 0, 1, 10, &[]).unwrap();
    assert_eq!(mesh.weights(16), Some([90, 165, 0, 0]));
    assert_eq!(mesh.weights(25), Some([80, 175, 0, 0]));
    assert_eq!(
        mesh.changes(),
        [
            WeightChange {
                vertex: 16,
                lane: 0,
                bone: ROOT,
                before: 100,
                after: 90
            },
            WeightChange {
                vertex: 16,
                lane: 1,
                bone: CHILD,
                before: 155,
                after: 165
            },
        ]
    );
    assert_eq!(mesh.undo(stamp), Err(RigError::Stale));
    assert!(mesh.undo(mesh.stamp()).unwrap());
    assert!(mesh.changes().is_empty());
}

#[test]
fn stroke_with_locked_or_missing_influence_is_rejected_as_one_operation() {
    let mut mesh = SkinDraft::new(
        "skin-A".into(),
        rig(),
        vec![
            vertex(16, VertexSpace::BindModel, [100, 155, 0, 0]),
            vertex(25, VertexSpace::BindModel, [0, 255, 0, 0]),
        ],
    )
    .unwrap();
    let stamp = mesh.stamp();
    assert_eq!(
        mesh.transfer(stamp, &[16], 0, 1, 10, &[ROOT]),
        Err(RigError::LockedInfluence)
    );
    assert_eq!(
        mesh.transfer(stamp, &[16, 25], 0, 1, 10, &[]),
        Err(RigError::UnsupportedWeights)
    );
    assert_eq!(mesh.weights(16), Some([100, 155, 0, 0]));
    assert_eq!(mesh.stamp(), stamp);
    let wrong_rig = rig().reference_pose();
    assert_eq!(
        mesh.deform_into(&wrong_rig, &mut Vec::new()),
        Err(RigError::Stale)
    );
}
