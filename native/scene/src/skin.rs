//! Narrow editable skin contract: known four-lane UNORM8 weights summing to
//! 255, already bound original slots, explicitly known vertex space.

use crate::StateStamp;
use crate::document::next_scene_id;
use crate::rig::{Pose, Rig, RigError};
use glam::DVec3;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::Arc;

const MAX_SKIN_VERTICES: usize = 300_000;
const MAX_STROKE: usize = 32_768;
const MAX_HISTORY_VERTICES: usize = 65_536;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VertexSpace {
    BindModel,
    PerBoneLocal,
    BakedPreview,
}
pub struct SkinVertex {
    pub slot: u32,
    pub position: [f64; 3],
    pub space: VertexSpace,
    pub bones: [Option<u32>; 4],
    pub weights: [u8; 4],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WeightChange {
    pub vertex: u32,
    pub lane: u8,
    pub bone: u32,
    pub before: u8,
    pub after: u8,
}

struct Vertex {
    slot: u32,
    original_bones: [Option<u32>; 4],
    bones: [Option<usize>; 4],
    local_points: [DVec3; 4],
    original: [u8; 4],
    weights: [u8; 4],
}

pub struct SkinDraft {
    revision: String,
    rig: Arc<Rig>,
    stamp: StateStamp,
    index: HashMap<u32, usize>,
    data: Vec<Vertex>,
    changed: BTreeSet<u32>,
    history: VecDeque<Vec<(usize, [u8; 4])>>,
    history_entries: usize,
}

impl SkinDraft {
    pub fn new(
        revision: String,
        rig: Arc<Rig>,
        vertices: Vec<SkinVertex>,
    ) -> Result<Self, RigError> {
        if revision.is_empty() || revision.len() > 1024 || vertices.len() > MAX_SKIN_VERTICES {
            return Err(RigError::Capacity);
        }
        let mut index = HashMap::with_capacity(vertices.len());
        let mut data = Vec::with_capacity(vertices.len());
        for vertex in vertices {
            if vertex.space == VertexSpace::BakedPreview {
                return Err(RigError::UnsupportedSpace);
            }
            if index.insert(vertex.slot, data.len()).is_some() {
                return Err(RigError::UnsupportedWeights);
            }
            if vertex.weights.into_iter().map(u16::from).sum::<u16>() != 255 {
                return Err(RigError::UnsupportedWeights);
            }
            let point = DVec3::from_array(vertex.position);
            if !point.is_finite() {
                return Err(RigError::InvalidTransform);
            }
            let mut bones = [None; 4];
            let mut local_points = [DVec3::ZERO; 4];
            for i in 0..4 {
                let Some(bone) = vertex.bones[i] else {
                    if vertex.weights[i] != 0 {
                        return Err(RigError::UnsupportedWeights);
                    }
                    continue;
                };
                let mapped = rig.index.get(&bone).copied().ok_or(RigError::MissingBone)?;
                bones[i] = Some(mapped);
                local_points[i] = match vertex.space {
                    VertexSpace::BindModel => rig.inverse_reference[mapped].transform_point3(point),
                    VertexSpace::PerBoneLocal => point,
                    VertexSpace::BakedPreview => return Err(RigError::UnsupportedSpace),
                };
                if !local_points[i].is_finite() {
                    return Err(RigError::InvalidTransform);
                }
            }
            data.push(Vertex {
                slot: vertex.slot,
                original_bones: vertex.bones,
                bones,
                local_points,
                original: vertex.weights,
                weights: vertex.weights,
            });
        }

        Ok(Self {
            revision,
            rig,
            stamp: StateStamp {
                scene: next_scene_id().map_err(|_| RigError::Capacity)?,
                serial: 0,
            },
            index,
            data,
            changed: BTreeSet::new(),
            history: VecDeque::new(),
            history_entries: 0,
        })
    }

    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn stamp(&self) -> StateStamp {
        self.stamp
    }

    pub fn weights(&self, slot: u32) -> Option<[u8; 4]> {
        self.index.get(&slot).map(|i| self.data[*i].weights)
    }

    /// A stroke transfers encoded units between exactly two distinct, non-zero,
    /// existing influences. Duplicate display corners of a source vertex count once.
    pub fn transfer(
        &mut self,
        expected: StateStamp,
        slots: &[u32],
        donor: u8,
        receiver: u8,
        units: u8,
        locked: &[u32],
    ) -> Result<(), RigError> {
        if expected != self.stamp {
            return Err(RigError::Stale);
        }
        if slots.is_empty() || slots.len() > MAX_STROKE || locked.len() > 4096 {
            return Err(RigError::Capacity);
        }
        if donor >= 4 || receiver >= 4 || donor == receiver || units == 0 {
            return Err(RigError::UnsupportedWeights);
        }
        let (from, to) = (usize::from(donor), usize::from(receiver));
        let unique: BTreeSet<u32> = slots.iter().copied().collect();
        let locked: BTreeSet<u32> = locked.iter().copied().collect();
        let mut updates = Vec::with_capacity(unique.len());
        for slot in unique {
            let i = self
                .index
                .get(&slot)
                .copied()
                .ok_or(RigError::UnsupportedWeights)?;
            let vertex = &self.data[i];
            let (Some(donor_bone), Some(receiver_bone)) =
                (vertex.original_bones[from], vertex.original_bones[to])
            else {
                return Err(RigError::UnsupportedWeights);
            };
            if locked.contains(&donor_bone) || locked.contains(&receiver_bone) {
                return Err(RigError::LockedInfluence);
            }
            // Editing a display bone may not split a pair of duplicate weight lanes.
            for (t, bone) in vertex.original_bones.iter().enumerate() {
                if t != from && *bone == Some(donor_bone) || t != to && *bone == Some(receiver_bone)
                {
                    return Err(RigError::UnsupportedWeights);
                }
            }
            if vertex.weights[from] <= units || vertex.weights[to] == 0 {
                return Err(RigError::UnsupportedWeights);
            }
            let mut next = vertex.weights;
            next[from] -= units;
            next[to] = next[to]
                .checked_add(units)
                .ok_or(RigError::UnsupportedWeights)?;
            updates.push((i, next));
        }
        self.advance()?;
        while self.history_entries + updates.len() > MAX_HISTORY_VERTICES {
            let Some(old) = self.history.pop_front() else {
                break;
            };
            self.history_entries -= old.len();
        }
        let mut before = Vec::with_capacity(updates.len());
        for (index, value) in updates {
            before.push((index, self.data[index].weights));
            self.set_weights(index, value);
        }
        self.history_entries += before.len();
        self.history.push_back(before);
        Ok(())
    }

    pub fn undo(&mut self, expected: StateStamp) -> Result<bool, RigError> {
        if expected != self.stamp {
            return Err(RigError::Stale);
        }
        if self.history.is_empty() {
            return Ok(false);
        }
        self.advance()?;
        if let Some(history) = self.history.pop_back() {
            self.history_entries -= history.len();
            for (index, weights) in history {
                self.set_weights(index, weights);
            }
        }
        Ok(true)
    }

    pub fn is_dirty(&self) -> bool {
        !self.changed.is_empty()
    }

    pub fn changes(&self) -> Vec<WeightChange> {
        let mut result = Vec::new();
        for &slot in &self.changed {
            let v = &self.data[self.index[&slot]];
            for k in 0..4 {
                if let Some(bone) = v.original_bones[k] {
                    if v.weights[k] != v.original[k] {
                        result.push(WeightChange {
                            vertex: slot,
                            lane: k as u8,
                            bone,
                            before: v.original[k],
                            after: v.weights[k],
                        });
                    }
                }
            }
        }
        result
    }

    pub fn deform_into(
        &self,
        pose: &Pose,
        output: &mut Vec<(u32, [f64; 3])>,
    ) -> Result<(), RigError> {
        if pose.rig_id != self.rig.id {
            return Err(RigError::Stale);
        }
        output.clear();
        output.reserve(self.data.len());
        for v in &self.data {
            let mut point = DVec3::ZERO;
            for i in 0..4 {
                if v.weights[i] != 0 {
                    let bone = v.bones[i].ok_or(RigError::MissingBone)?;
                    point += pose.world[bone].transform_point3(v.local_points[i])
                        * (f64::from(v.weights[i]) / 255.0);
                }
            }
            if !point.is_finite() {
                output.clear();
                return Err(RigError::InvalidTransform);
            }
            output.push((v.slot, point.to_array()));
        }
        Ok(())
    }

    fn advance(&mut self) -> Result<(), RigError> {
        self.stamp.serial = self.stamp.serial.checked_add(1).ok_or(RigError::Capacity)?;
        Ok(())
    }
    fn set_weights(&mut self, index: usize, value: [u8; 4]) {
        let v = &mut self.data[index];
        v.weights = value;
        if v.original == value {
            self.changed.remove(&v.slot);
        } else {
            self.changed.insert(v.slot);
        }
    }
}
