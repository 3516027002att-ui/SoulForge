use soulforge_scene::*;
use std::collections::HashMap;
use std::sync::Arc;

fn bind(weights: &[u8], joints: &[u8]) -> Result<SkinDraft, RigError> {
    let mut child = LocalPose::IDENTITY;
    child.translation = [0.0, 3.0, 0.0];
    let mut root = LocalPose::IDENTITY;
    root.scale = [2.0, 1.0, 1.0];
    root.translation = [1.0, 0.0, 0.0];
    let rig = Arc::new(
        Rig::new(
            "skeleton".into(),
            vec![
                BoneSlot {
                    id: 65535,
                    parent: Some(9),
                    reference: child,
                },
                BoneSlot {
                    id: 9,
                    parent: None,
                    reference: root,
                },
            ],
        )
        .unwrap(),
    );
    let mesh = Arc::new(
        Mesh::new(
            vec![[-1., 0., 0.], [2., 1., 0.], [0., -2., 1.]],
            vec![Triangle {
                indices: [2, 0, 1],
                source_primitive: u32::MAX,
            }],
        )
        .unwrap(),
    );
    SkinDraft::bind_mesh("a".repeat(64), rig, mesh, weights, joints)
}

fn joints() -> Vec<u8> {
    [9, 0, 255, 255, 0, 0, 0, 0].repeat(3)
}

fn export(s: &SkinDraft, expected: StateStamp) -> Result<Vec<u8>, RigError> {
    let labels = HashMap::from([(9, "root".into()), (65535, "child".into())]);
    s.export_bind_glb(
        expected,
        BindExport {
            mesh: 7,
            face_set: 5,
            labels: &labels,
            uv_sets: &[],
        },
    )
}

#[test]
fn dense_mesh_binding_checks_all_lengths_joint_references_and_quantized_sums() {
    let weights = [127, 128, 0, 0].repeat(3);
    assert!(bind(&weights, &joints()).is_ok());
    assert!(matches!(
        bind(&weights[1..], &joints()),
        Err(RigError::UnsupportedWeights)
    ));
    assert!(matches!(
        bind(&weights, &joints()[2..]),
        Err(RigError::UnsupportedWeights)
    ));
    assert!(matches!(
        bind(&[0; 12], &joints()),
        Err(RigError::UnsupportedWeights)
    ));
    assert!(matches!(
        bind(&weights, &[0; 24]),
        Err(RigError::MissingBone)
    ));
}

#[test]
fn glb_rejects_ambiguous_active_joints_without_discarding_the_draft() {
    let mut ids = joints();
    ids[2..4].copy_from_slice(&9u16.to_le_bytes());
    let draft = bind(&[100, 155, 0, 0].repeat(3), &ids).unwrap();
    assert_eq!(
        export(&draft, draft.stamp()),
        Err(RigError::UnsupportedWeights)
    );
    assert!(draft.changes().is_empty());
}

#[test]
fn exported_skin_is_a_read_only_snapshot_of_the_current_draft() {
    let mut draft = bind(&[100, 155, 0, 0].repeat(3), &joints()).unwrap();
    let start = draft.stamp();
    let first = export(&draft, start).unwrap();
    assert_eq!(&first[0..4], b"glTF");
    draft.transfer(start, &[0], 0, 1, 17, &[]).unwrap();
    let edited = draft.stamp();
    assert_eq!(export(&draft, start), Err(RigError::Stale));
    let second = export(&draft, edited).unwrap();
    assert_ne!(first, second);
    assert_eq!(draft.stamp(), edited);
    assert_eq!(draft.changes().len(), 2);
    assert_eq!(export(&draft, edited).unwrap(), second);
    draft.undo(edited).unwrap();
    assert_eq!(export(&draft, draft.stamp()).unwrap(), first);
    assert!(draft.can_redo());
}

#[test]
fn export_checks_each_uv_stream_and_omits_path_like_labels() {
    let draft = bind(&[100, 155, 0, 0].repeat(3), &joints()).unwrap();
    let labels = HashMap::from([(9, "dir/label".into()), (65535, "child".into())]);
    let save = |uv_sets: &[Arc<[[f32; 2]]>]| {
        draft.export_bind_glb(
            draft.stamp(),
            BindExport {
                mesh: 0,
                face_set: 5,
                labels: &labels,
                uv_sets,
            },
        )
    };
    let valid: Arc<[[f32; 2]]> = Arc::new([[0., -1.5], [2., 3.], [0., 0.]]);
    assert_eq!(save(&vec![valid.clone(); 5]), Err(RigError::Capacity));
    assert_eq!(
        save(&[valid.clone(), Arc::new([[1., 1.]; 2])]),
        Err(RigError::UnsupportedSpace)
    );
    assert_eq!(
        save(&[Arc::new([[0., f32::NAN]; 3])]),
        Err(RigError::InvalidTransform)
    );
    let bytes = save(&vec![valid; 4]).unwrap();
    let end = 20 + u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    let directory: serde_json::Value = serde_json::from_slice(&bytes[20..end]).unwrap();
    assert_eq!(directory["bufferViews"][0]["byteStride"], 56);
    assert_eq!(
        directory["meshes"][0]["primitives"][0]["attributes"]["TEXCOORD_3"],
        8
    );
    assert!(directory["nodes"][3].get("name").is_none());
    assert_eq!(directory["nodes"][3]["extras"]["slot"], 9);
}

#[test]
fn lossy_bind_matrices_and_unbound_or_anonymous_sources_cannot_be_exported() {
    let rig = Arc::new(
        Rig::new(
            "synthetic".into(),
            vec![BoneSlot {
                id: 0,
                parent: None,
                reference: LocalPose {
                    translation: [1e40, 0., 0.],
                    ..LocalPose::IDENTITY
                },
            }],
        )
        .unwrap(),
    );
    let mesh = Arc::new(
        Mesh::new(
            vec![[1., 0., 0.], [0., 1., 0.], [0., 0., 0.]],
            vec![Triangle {
                indices: [0, 1, 2],
                source_primitive: 0,
            }],
        )
        .unwrap(),
    );
    let open = |revision| {
        SkinDraft::bind_mesh(
            revision,
            rig.clone(),
            mesh.clone(),
            &[255, 0, 0, 0].repeat(3),
            &[0; 24],
        )
        .unwrap()
    };
    let anonymous = open("unknown".into());
    assert_eq!(export(&anonymous, anonymous.stamp()), Err(RigError::Stale));
    let bound = open("1".repeat(64));
    assert_eq!(
        export(&bound, bound.stamp()),
        Err(RigError::InvalidTransform)
    );
    let unsupported = SkinDraft::new(
        "1".repeat(64),
        rig,
        vec![SkinVertex {
            slot: 5,
            position: [1., 2., 3.],
            space: VertexSpace::BindModel,
            bones: [Some(0), None, None, None],
            weights: [255, 0, 0, 0],
        }],
    )
    .unwrap();
    assert_eq!(
        export(&unsupported, unsupported.stamp()),
        Err(RigError::UnsupportedSpace)
    );
}
