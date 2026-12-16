use soulforge_scene::*;
use std::sync::Arc;

const ROOT: u32 = 10;
const CHILD: u32 = 20;

#[test]
fn dense_projection_reuses_two_buffers_preserves_order_and_publishes_only_finite_positions() {
    let rig = rig();
    let pose = rig.pose(&[(CHILD, local(13.0))]).unwrap();
    let data: Vec<_> = (0..3)
        .map(|i| vertex(i, VertexSpace::BindModel, [100, 155, 0, 0]))
        .collect();
    let draft = SkinDraft::new("a".into(), Arc::clone(&rig), data).unwrap();
    let mut mesh = Mesh::new(
        vec![[0.0; 3]; 3],
        vec![Triangle {
            indices: [2, 0, 1],
            source_primitive: 47,
        }],
    )
    .unwrap();
    let first = mesh.positions().as_ptr();
    let mut scratch = Vec::new();
    let mut reference = Vec::new();
    draft.deform_into(&pose, &mut reference).unwrap();
    let root = [0.25, 1.0, -5.0];
    let (min, max) = draft
        .project_mesh(&pose, root, &mut mesh, &mut scratch)
        .unwrap();
    assert_eq!(scratch.as_ptr(), first);
    let second = mesh.positions().as_ptr();
    assert_ne!(first, second);
    assert_eq!((min, max), mesh.bounds());
    for (slot, p) in reference {
        let expected = std::array::from_fn(|i| (p[i] + root[i]) as f32);
        assert_eq!(mesh.positions()[slot as usize], expected);
    }
    assert_eq!(
        draft.bone_ids(0),
        Some([Some(ROOT), Some(CHILD), None, None])
    );
    assert_eq!(draft.bone_ids(3), None);
    assert_eq!(mesh.source_vertices(47), Some([2, 0, 1]));
    let visible = mesh.positions().to_vec();
    for offset in [f64::NAN, f64::INFINITY, 1.0e70] {
        assert_eq!(
            draft.project_mesh(&pose, [offset, 0.0, 0.0], &mut mesh, &mut scratch),
            Err(RigError::InvalidTransform)
        );
        assert_eq!(mesh.positions(), visible.as_slice());
        assert_eq!(mesh.positions().as_ptr(), second);
    }
    let foreign = soulforge_scene::Rig::new("another".into(), rig.slots().collect()).unwrap();
    assert_eq!(
        draft.project_mesh(&foreign.reference_pose(), root, &mut mesh, &mut scratch),
        Err(RigError::Stale)
    );
    draft
        .project_mesh(&pose, root, &mut mesh, &mut scratch)
        .unwrap();
    assert_eq!(mesh.positions().as_ptr(), first);
    assert_eq!(scratch.as_ptr(), second);
    let sparse = SkinDraft::new(
        "b".into(),
        rig,
        (1..=3)
            .map(|i| vertex(i, VertexSpace::BindModel, [100, 155, 0, 0]))
            .collect(),
    )
    .unwrap();
    assert_eq!(
        sparse.project_mesh(&pose, root, &mut mesh, &mut scratch),
        Err(RigError::UnsupportedSpace)
    );
    assert_eq!(
        sparse.bone_ids(3),
        Some([Some(ROOT), Some(CHILD), None, None])
    );
    assert_eq!(mesh.positions(), visible.as_slice());
}

#[test]
fn dense_and_sparse_palettes_keep_all_original_u32_ids_distinct_from_unused_lanes() {
    let rig = Arc::new(
        Rig::new(
            "palette".into(),
            vec![
                BoneSlot {
                    id: u32::MAX,
                    parent: None,
                    reference: local(0.0),
                },
                BoneSlot {
                    id: 65535,
                    parent: Some(u32::MAX),
                    reference: local(1.0),
                },
            ],
        )
        .unwrap(),
    );
    let bones = [Some(u32::MAX), Some(65535), None, None];
    for slot in [0, u32::MAX] {
        let data = SkinVertex {
            bones,
            ..vertex(slot, VertexSpace::BindModel, [200, 55, 0, 0])
        };
        let mut draft = SkinDraft::new("mesh".into(), Arc::clone(&rig), vec![data]).unwrap();
        assert_eq!(draft.bone_ids(slot), Some(bones));
        assert_eq!(draft.bone_ids(12), None);
        assert_eq!(
            draft.transfer(draft.stamp(), &[slot], 0, 1, 2, &[u32::MAX]),
            Err(RigError::LockedInfluence)
        );
        draft
            .transfer(draft.stamp(), &[slot], 0, 1, 2, &[])
            .unwrap();
        assert_eq!(
            draft
                .changes()
                .into_iter()
                .map(|edit| (edit.vertex, edit.bone, edit.after))
                .collect::<Vec<_>>(),
            [(slot, u32::MAX, 198), (slot, 65535, 57)]
        );
    }
}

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

fn sample_skin() -> SkinDraft {
    SkinDraft::new(
        "skin-A".into(),
        rig(),
        vec![
            vertex(16, VertexSpace::BindModel, [100, 155, 0, 0]),
            vertex(25, VertexSpace::BindModel, [80, 175, 0, 0]),
        ],
    )
    .unwrap()
}

fn remote_weights() -> Vec<WeightChange> {
    let mut source = sample_skin();
    source
        .transfer(source.stamp(), &[16, 25], 0, 1, 10, &[])
        .unwrap();
    source.changes()
}

#[test]
fn imported_weights_validate_all_original_lanes_and_only_undo_new_vertices() {
    let incoming = remote_weights();
    let mut skin = sample_skin();
    skin.transfer(skin.stamp(), &[16], 0, 1, 10, &[]).unwrap();
    let start = skin.stamp();
    let review = skin.review_weights(start, &incoming, &[]).unwrap();
    assert_eq!(
        review.iter().map(|r| r.current).collect::<Vec<_>>(),
        [90, 165, 80, 175]
    );
    assert!(review.iter().all(|r| !r.conflict));
    assert_eq!(skin.stamp(), start);
    let merge = || WeightOperation::Merge {
        changes: &incoming,
        locked: &[],
    };
    assert_eq!(skin.edit_checked(start, merge(), |_| Ok(1)), Ok(Some(1)));
    assert_eq!(skin.changes(), incoming);
    assert_eq!(skin.stamp().serial, start.serial + 1);
    assert_eq!(
        skin.edit_checked(start, merge(), |_| Ok(())),
        Err(RigError::Stale)
    );
    assert_eq!(
        skin.edit_checked(skin.stamp(), merge(), |_| Ok(())),
        Ok(None)
    );
    assert!(skin.undo(skin.stamp()).unwrap());
    assert_eq!(skin.weights(16), Some([90, 165, 0, 0]));
    assert_eq!(skin.weights(25), Some([80, 175, 0, 0]));
    assert!(skin.can_redo());
    assert!(skin.redo(skin.stamp()).unwrap());
    assert_eq!(skin.changes(), incoming);
}

#[test]
fn invalid_weight_packets_preserve_the_draft_stamp_and_redo_cursor() {
    let mut skin = sample_skin();
    skin.transfer(skin.stamp(), &[25], 0, 1, 2, &[]).unwrap();
    skin.undo(skin.stamp()).unwrap();
    let start = skin.stamp();
    let incoming = remote_weights();
    let last = *incoming.last().unwrap();
    for invalid in [
        WeightChange {
            vertex: 999,
            ..last
        },
        WeightChange { lane: 4, ..last },
        WeightChange { bone: ROOT, ..last },
        WeightChange { lane: 2, ..last },
        WeightChange {
            before: 174,
            ..last
        },
        WeightChange { after: 0, ..last },
        WeightChange { after: 184, ..last },
        WeightChange {
            after: last.before,
            ..last
        },
        incoming[2],
    ] {
        let mut bad = incoming.clone();
        bad[3] = invalid;
        assert!(
            skin.edit_checked(
                start,
                WeightOperation::Merge {
                    changes: &bad,
                    locked: &[]
                },
                |_| Ok(())
            )
            .is_err()
        );
    }
    assert_eq!(
        skin.review_weights(start, &incoming, &[ROOT]).err(),
        Some(RigError::LockedInfluence)
    );
    assert_eq!(skin.stamp(), start);
    assert!(!skin.is_dirty());
    assert!(!skin.can_undo());
    assert!(skin.redo(start).unwrap());
    let review = skin.review_weights(skin.stamp(), &incoming, &[]).unwrap();
    assert_eq!(
        review.iter().map(|r| r.conflict).collect::<Vec<_>>(),
        [false, false, true, true]
    );
    assert_eq!(
        skin.edit_checked(
            skin.stamp(),
            WeightOperation::Merge {
                changes: &incoming,
                locked: &[]
            },
            |_| Ok(())
        ),
        Err(RigError::Conflict)
    );
    assert_eq!(skin.weights(16), Some([100, 155, 0, 0]));
    assert_eq!(skin.weights(25), Some([78, 177, 0, 0]));
}

#[test]
fn failed_deformation_does_not_publish_weights_or_advance_either_history_stack() {
    let mut skin = sample_skin();
    let incoming = remote_weights();
    let start = skin.stamp();
    let fail = |_: &SkinDraft| Err::<(), _>(RigError::InvalidTransform);
    let merge = || WeightOperation::Merge {
        changes: &incoming,
        locked: &[],
    };
    assert_eq!(
        skin.edit_checked(start, merge(), fail),
        Err(RigError::InvalidTransform)
    );
    assert_eq!(skin.stamp(), start);
    assert!(!skin.can_undo() && !skin.can_redo() && !skin.is_dirty());
    skin.edit_checked(start, merge(), |_| Ok(())).unwrap();
    let applied = skin.stamp();
    assert_eq!(
        skin.edit_checked(applied, WeightOperation::Undo, fail),
        Err(RigError::InvalidTransform)
    );
    assert_eq!(skin.changes(), incoming);
    skin.undo(applied).unwrap();
    assert_eq!(
        skin.edit_checked(skin.stamp(), WeightOperation::Redo, fail),
        Err(RigError::InvalidTransform)
    );
    assert!(!skin.is_dirty() && skin.can_redo());
    skin.transfer(skin.stamp(), &[16], 0, 1, 8, &[]).unwrap();
    assert!(!skin.can_redo());
    skin.transfer(skin.stamp(), &[16], 1, 0, 8, &[]).unwrap();
    assert!(!skin.is_dirty() && skin.can_undo());
}

#[test]
fn independently_modified_lanes_of_the_same_vertex_still_conflict_as_one_vector() {
    let rig = Arc::new(
        Rig::new(
            "four".into(),
            (0..4)
                .map(|id| BoneSlot {
                    id,
                    parent: (id != 0).then_some(0),
                    reference: LocalPose::IDENTITY,
                })
                .collect(),
        )
        .unwrap(),
    );
    let mut skin = SkinDraft::new(
        "model".into(),
        rig,
        vec![SkinVertex {
            bones: [Some(0), Some(1), Some(2), Some(3)],
            ..vertex(3, VertexSpace::BindModel, [40, 60, 75, 80])
        }],
    )
    .unwrap();
    skin.transfer(skin.stamp(), &[3], 2, 3, 10, &[]).unwrap();
    let incoming = skin.changes();
    skin.undo(skin.stamp()).unwrap();
    skin.transfer(skin.stamp(), &[3], 0, 1, 10, &[]).unwrap();
    let start = skin.stamp();
    let review = skin.review_weights(start, &incoming, &[]).unwrap();
    assert_eq!(review[0].current, incoming[0].before);
    assert_eq!(review[1].current, incoming[1].before);
    assert!(review.iter().all(|row| row.conflict));
    let edit = WeightOperation::Merge {
        changes: &incoming,
        locked: &[],
    };
    assert_eq!(
        skin.edit_checked(start, edit, |_| Ok(())),
        Err(RigError::Conflict)
    );
    assert_eq!(skin.weights(3), Some([30, 70, 75, 80]));
    assert_eq!(skin.stamp(), start);
}

#[test]
fn transfer_cannot_leave_a_draft_too_large_to_round_trip() {
    let last = (MAX_WEIGHT_CHANGES / 2) as u32;
    let mut mesh = SkinDraft::new(
        "asset-A".into(),
        rig(),
        (0..=last)
            .map(|id| vertex(id, VertexSpace::BindModel, [80, 175, 0, 0]))
            .collect(),
    )
    .unwrap();
    mesh.transfer(mesh.stamp(), &(0..last).collect::<Vec<_>>(), 0, 1, 1, &[])
        .unwrap();
    let stamp = mesh.stamp();
    assert_eq!(mesh.changes().len(), MAX_WEIGHT_CHANGES);
    assert_eq!(
        mesh.transfer(stamp, &[last], 0, 1, 1, &[]),
        Err(RigError::Capacity)
    );
    assert_eq!(mesh.stamp(), stamp);
    mesh.transfer(stamp, &[0], 1, 0, 1, &[]).unwrap();
    mesh.transfer(mesh.stamp(), &[last], 0, 1, 1, &[]).unwrap();
    assert_eq!(mesh.changes().len(), MAX_WEIGHT_CHANGES);
}
