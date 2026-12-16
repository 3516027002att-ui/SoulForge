//! Verified FLVER UNORM8 draft adapter. Any ambiguity leaves only static geometry.
use crate::motion_projection::NativeLocalPose;
use crate::wire::{invalid, rejected};
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use soulforge_scene::{
    BoneSlot, LocalPose, Mesh, Pose, Rig, SkinDraft, SkinVertex, VertexSpace, WeightChange,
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
#[napi(object)]
pub struct NativeWeightChange {
    pub vertex: u32,
    pub lane: u8,
    pub bone: u32,
    pub before: u8,
    pub after: u8,
}
impl From<WeightChange> for NativeWeightChange {
    fn from(value: WeightChange) -> Self {
        Self {
            vertex: value.vertex,
            lane: value.lane,
            bone: value.bone,
            before: value.before,
            after: value.after,
        }
    }
}

pub(crate) struct SkinPreview {
    pub draw: usize,
    mesh: Arc<Mesh>,
    rig: Arc<Rig>,
    pose: Pose,
    draft: SkinDraft,
    ids_by_vertex: Vec<[Option<u32>; 4]>,
    labels: HashMap<u32, String>,
    scratch: Vec<(u32, [f64; 3])>,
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

        let rig = Arc::new(Rig::new(revision.clone(), slots).map_err(rejected)?);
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
        let mut ids_by_vertex = Vec::with_capacity(len);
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
            ids_by_vertex.push(bone_ids);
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
            mesh,
            rig,
            pose,
            draft,
            ids_by_vertex,
            labels,
            scratch: Vec::new(),
        })
    }

    pub fn vertex(&self, slot: u32) -> Result<PreviewVertex> {
        let weights = self
            .draft
            .weights(slot)
            .ok_or_else(|| invalid("MissingObject"))?;
        let bones = self.ids_by_vertex[slot as usize];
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
            revision: format!("flver-rig:{}", self.rig.revision()),
            bones,
        })
    }

    pub fn change(
        &mut self,
        slot: u32,
        donor: u32,
        receiver: u32,
        units: u32,
        locked: &[u32],
    ) -> Result<Arc<Mesh>> {
        let u8_value = |input| u8::try_from(input).map_err(|_| invalid("UnsupportedWeights"));
        self.draft
            .transfer(
                self.draft.stamp(),
                &[slot],
                u8_value(donor)?,
                u8_value(receiver)?,
                u8_value(units)?,
                locked,
            )
            .map_err(rejected)?;
        let next = self.image_mesh_while_current();
        if next.is_err() {
            let _ = self.draft.undo(self.draft.stamp());
        }
        next
    }

    pub fn try_pose(&mut self, bone: u32, angle_degrees: f64) -> Result<Arc<Mesh>> {
        if !angle_degrees.is_finite() || !(-180.0..=180.0).contains(&angle_degrees) {
            return Err(invalid("InvalidNumber"));
        }
        let next = if angle_degrees == 0.0 {
            self.rig.reference_pose()
        } else {
            let mut local = self
                .rig
                .local_reference(bone)
                .ok_or_else(|| invalid("MissingBone"))?;
            local.rotation = merge_quat(local.rotation, axis(angle_degrees.to_radians(), 1));
            self.rig.pose(&[(bone, local)]).map_err(rejected)?
        };
        let mesh = Self::mesh_for(&self.mesh, &self.draft, &next, &mut self.scratch)?;
        self.pose = next;
        Ok(mesh)
    }

    pub fn undo(&mut self) -> Result<Option<Arc<Mesh>>> {
        if !self.draft.undo(self.draft.stamp()).map_err(rejected)? {
            return Ok(None);
        }
        self.image_mesh_while_current().map(Some)
    }

    pub fn is_dirty(&self) -> bool {
        self.draft.is_dirty()
    }
    pub fn changes(&self) -> Vec<NativeWeightChange> {
        self.draft.changes().into_iter().map(Into::into).collect()
    }

    fn image_mesh_while_current(&mut self) -> Result<Arc<Mesh>> {
        Self::mesh_for(&self.mesh, &self.draft, &self.pose, &mut self.scratch)
    }
    fn mesh_for(
        mesh: &Mesh,
        draft: &SkinDraft,
        pose: &Pose,
        scratch: &mut Vec<(u32, [f64; 3])>,
    ) -> Result<Arc<Mesh>> {
        draft.deform_into(pose, scratch).map_err(rejected)?;
        let positions = scratch
            .iter()
            .map(|(_, position)| position.map(|x| x as f32))
            .collect();
        Ok(Arc::new(mesh.with_positions(positions).map_err(rejected)?))
    }
}
