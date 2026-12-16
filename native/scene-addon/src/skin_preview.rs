//! Verified FLVER UNORM8 draft adapter. Any ambiguity leaves only static geometry.
use crate::motion_projection::{
    NativeLocalPose, NativeMotion, NativeMotionProject, NativeSkinMotion,
};
use crate::skin_draft::NativeWeightChange;
use crate::wire::{invalid, rejected};
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use soulforge_scene::{
    BoneSlot, LocalPose, Mesh, Pose, Rig, RootSample, SkinDraft, SkinVertex, VertexSpace,
    WeightChange, WeightOperation, WeightReview,
};
use std::collections::HashMap;
use std::sync::Arc;

#[napi(object)]
pub struct NativeFlverBone {
    pub index: u32,
    pub name: String,
    pub parent_index: i32,
    pub translation: Vec<f64>,
    pub rotation: Vec<f64>,
    pub scale: Vec<f64>,
    pub reference_fk_matrix: Vec<f64>,
}
#[napi(object)]
pub struct NativeFlverSkin {
    pub weights: Buffer,
    pub joints: Buffer,
    pub bones: Vec<NativeFlverBone>,
}
#[napi(object)]
pub struct NativeExportBone {
    pub slot: u32,
    pub parent: Option<u32>,
    pub label: String,
    pub reference: NativeLocalPose,
}
#[napi(object)]
pub struct NativeExportRig {
    pub revision: String,
    pub bones: Vec<NativeExportBone>,
}
#[napi(object)]
pub struct PreviewWeightLane {
    pub lane: u32,
    pub weight: u32,
    pub bone: Option<u32>,
    pub label: Option<String>,
}
#[napi(object)]
pub struct PreviewVertex {
    pub slot: u32,
    pub lanes: Vec<PreviewWeightLane>,
}
pub(crate) type SkinBounds = ([f64; 3], [f64; 3]);

pub(crate) struct SkinPreview {
    pub draw: usize,
    reference: Arc<Mesh>,
    reference_bounds: SkinBounds,
    rig: Arc<Rig>,
    pose: Option<(Pose, [f64; 3])>,
    motion: Option<(NativeMotion, NativeSkinMotion)>,
    draft: SkinDraft,
    labels: HashMap<u32, String>,
    staging: Vec<[f32; 3]>,
}

fn triplet(input: Vec<f64>) -> Result<[f64; 3]> {
    <[f64; 3]>::try_from(input).map_err(|_| invalid("InvalidVectorLength"))
}
fn merge_quat(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let [x, y, z, w] = a;
    let [i, j, k, r] = b;
    [
        w * i + x * r + y * k - z * j,
        w * j - x * k + y * r + z * i,
        w * k + x * j - y * i + z * r,
        w * r - x * i - y * j - z * k,
    ]
}
fn axis(rotation: f64, i: usize) -> [f64; 4] {
    let (s, c) = (rotation * 0.5).sin_cos();
    let mut q = [0.0, 0.0, 0.0, c];
    q[i] = s;
    q
}

impl SkinPreview {
    pub fn new(
        draw: usize,
        revision: String,
        mesh: Arc<Mesh>,
        reference_bounds: SkinBounds,
        input: NativeFlverSkin,
    ) -> Result<Self> {
        let len = mesh.positions().len();
        if input.weights.len() != len * 4
            || input.joints.len() != len * 8
            || input.bones.is_empty()
            || input.bones.len() > 512
        {
            return Err(invalid("UnsupportedWeights"));
        }

        let mut slots = Vec::with_capacity(input.bones.len());
        let mut reference = Vec::with_capacity(input.bones.len());
        let mut labels = HashMap::with_capacity(input.bones.len());
        for bone in input.bones {
            if bone.parent_index < -1
                || bone.reference_fk_matrix.len() != 16
                || !bone.reference_fk_matrix.iter().all(|e| e.is_finite())
            {
                return Err(invalid("InvalidRigBind"));
            }
            let [x, y, z] = triplet(bone.rotation)?;
            // C# FLVER uses row-vector S*Rx*Rz*Ry*T. In columns that is Ry*Rz*Rx.
            let rotation = merge_quat(merge_quat(axis(y, 1), axis(z, 2)), axis(x, 0));
            slots.push(BoneSlot {
                id: bone.index,
                parent: u32::try_from(bone.parent_index).ok(),
                reference: LocalPose {
                    translation: triplet(bone.translation)?,
                    rotation,
                    scale: triplet(bone.scale)?,
                },
            });
            labels.insert(bone.index, bone.name);
            reference.push((bone.index, bone.reference_fk_matrix));
        }

        let rig = Arc::new(Rig::new(format!("flver-rig:{revision}"), slots).map_err(rejected)?);
        let pose = rig.reference_pose();
        for (id, matrix) in reference {
            for p in [
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [0.0, 0.0, 1.0],
            ] {
                let original: [f64; 3] = std::array::from_fn(|i| {
                    matrix[12 + i] + p[0] * matrix[i] + p[1] * matrix[4 + i] + p[2] * matrix[8 + i]
                });
                let actual = pose.world_point(id, p).map_err(rejected)?;
                if original
                    .into_iter()
                    .zip(actual)
                    .any(|(a, b)| (a - b).abs() > 2e-5 * (1.0 + a.abs().max(b.abs())))
                {
                    return Err(invalid("InvalidRigBind"));
                }
            }
        }

        let mut vertices = Vec::with_capacity(len);
        for (i, (pos, weights)) in mesh
            .positions()
            .iter()
            .zip(input.weights.chunks_exact(4))
            .enumerate()
        {
            let bone_ids = std::array::from_fn(|lane| {
                let at = i * 8 + lane * 2;
                (weights[lane] > 0).then(|| {
                    u32::from(u16::from_le_bytes([input.joints[at], input.joints[at + 1]]))
                })
            });
            vertices.push(SkinVertex {
                slot: i as u32,
                bones: bone_ids,
                position: pos.map(f64::from),
                space: VertexSpace::BindModel,
                weights: [weights[0], weights[1], weights[2], weights[3]],
            });
        }
        let draft = SkinDraft::new(revision, Arc::clone(&rig), vertices).map_err(rejected)?;
        Ok(Self {
            draw,
            reference: mesh,
            reference_bounds,
            rig,
            pose: None,
            motion: None,
            draft,
            labels,
            staging: Vec::new(),
        })
    }

    pub fn vertex(&self, slot: u32) -> Result<PreviewVertex> {
        let weights = self
            .draft
            .weights(slot)
            .ok_or_else(|| invalid("MissingObject"))?;
        let bones = self
            .draft
            .bone_ids(slot)
            .ok_or_else(|| invalid("MissingObject"))?;
        let lanes = weights
            .into_iter()
            .enumerate()
            .map(|(i, weight)| PreviewWeightLane {
                lane: i as u32,
                weight: u32::from(weight),
                bone: bones[i],
                label: bones[i].and_then(|id| self.labels.get(&id).cloned()),
            })
            .collect();
        Ok(PreviewVertex { slot, lanes })
    }

    pub fn reference_rig(&self) -> Result<NativeExportRig> {
        let bones = self
            .rig
            .slots()
            .map(|bone| {
                Ok(NativeExportBone {
                    slot: bone.id,
                    parent: bone.parent,
                    label: self
                        .labels
                        .get(&bone.id)
                        .cloned()
                        .ok_or_else(|| invalid("MissingBone"))?,
                    reference: bone.reference.into(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(NativeExportRig {
            revision: self.rig.revision().to_owned(),
            bones,
        })
    }

    pub fn edit(
        &mut self,
        mesh: &mut Arc<Mesh>,
        operation: WeightOperation<'_>,
    ) -> Result<Option<SkinBounds>> {
        self.draft
            .edit_checked(self.draft.stamp(), operation, |draft| {
                // At rest an edit cannot move the bind positions. Keep the exact
                // original f32 buffer and do not visit every vertex on each stroke.
                let Some((pose, root)) = &self.pose else {
                    return Ok(self.reference_bounds);
                };
                draft.project_mesh(pose, *root, Arc::make_mut(mesh), &mut self.staging)
            })
            .map_err(rejected)
    }

    pub fn motion_info(&self) -> Option<NativeSkinMotion> {
        self.motion.as_ref().map(|(_, info)| info.clone())
    }

    pub fn open_motion(
        &mut self,
        mesh: &mut Arc<Mesh>,
        project: NativeMotionProject,
    ) -> Result<SkinBounds> {
        let mut candidate = NativeMotion::bind(project, Some(Arc::clone(&self.rig)))?;
        let sample = candidate.sample_pose(0.0)?;
        let info = candidate.preview(&sample, false);
        let bounds = self.apply_pose(mesh, sample.target, [0.0; 3])?;
        self.motion = Some((candidate, info));
        Ok(bounds)
    }

    pub fn seek_motion(
        &mut self,
        mesh: &mut Arc<Mesh>,
        time: f64,
        place_root: bool,
    ) -> Result<SkinBounds> {
        let (motion, info) = self.motion.as_mut().ok_or_else(|| invalid("Closed"))?;
        let sample = motion.sample_pose(time)?;
        let root = match (sample.target_root, place_root) {
            (RootSample::Known(delta), true) => delta,
            (RootSample::Unknown, true) => return Err(invalid("RootUnknown")),
            (_, false) => [0.0; 3],
        };
        let bounds = self
            .draft
            .project_mesh(&sample.target, root, Arc::make_mut(mesh), &mut self.staging)
            .map_err(rejected)?;
        *info = motion.preview(&sample, place_root);
        self.pose = Some((sample.target, root));
        Ok(bounds)
    }

    fn apply_pose(
        &mut self,
        mesh: &mut Arc<Mesh>,
        pose: Pose,
        root: [f64; 3],
    ) -> Result<SkinBounds> {
        let bounds = self
            .draft
            .project_mesh(&pose, root, Arc::make_mut(mesh), &mut self.staging)
            .map_err(rejected)?;
        self.pose = Some((pose, root));
        Ok(bounds)
    }

    pub fn restore_bind(&mut self, mesh: &mut Arc<Mesh>) -> SkinBounds {
        *mesh = Arc::clone(&self.reference);
        self.pose = None;
        self.motion = None;
        self.reference_bounds
    }

    pub fn review(&self, changes: &[WeightChange], locked: &[u32]) -> Result<Vec<WeightReview>> {
        self.draft
            .review_weights(self.draft.stamp(), changes, locked)
            .map_err(rejected)
    }

    pub fn can_undo(&self) -> bool {
        self.draft.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.draft.can_redo()
    }

    pub fn try_pose(
        &mut self,
        mesh: &mut Arc<Mesh>,
        bone: u32,
        angle_degrees: f64,
    ) -> Result<SkinBounds> {
        if !angle_degrees.is_finite() || !(-180.0..=180.0).contains(&angle_degrees) {
            return Err(invalid("InvalidNumber"));
        }
        if angle_degrees == 0.0 {
            return Ok(self.restore_bind(mesh));
        }
        let mut local = self
            .rig
            .local_reference(bone)
            .ok_or_else(|| invalid("MissingBone"))?;
        local.rotation = merge_quat(local.rotation, axis(angle_degrees.to_radians(), 1));
        let next = self.rig.pose(&[(bone, local)]).map_err(rejected)?;
        let bounds = self.apply_pose(mesh, next, [0.0; 3])?;
        self.motion = None;
        Ok(bounds)
    }

    pub fn is_dirty(&self) -> bool {
        self.draft.is_dirty()
    }
    pub fn changes(&self) -> Vec<NativeWeightChange> {
        self.draft.changes().into_iter().map(Into::into).collect()
    }
}
