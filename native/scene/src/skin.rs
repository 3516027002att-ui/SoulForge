//! Narrow editable skin contract: known four-lane UNORM8 weights summing to
//! 255, already bound original slots, explicitly known vertex space.

mod glb;
pub use glb::{BindExport, MAX_SKIN_GLB_BYTES};

use crate::document::next_scene_id;
use crate::rig::{Pose, Rig, RigError};
use crate::{Mesh, StateStamp};
use glam::DVec3;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::Arc;

const MAX_SKIN_VERTICES: usize = 300_000;
pub const MAX_WEIGHT_CHANGES: usize = 8192;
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

#[derive(Clone, Copy)]
pub enum WeightOperation<'a> {
    Transfer {
        slots: &'a [u32],
        donor: u8,
        receiver: u8,
        units: u8,
        locked: &'a [u32],
    },
    Merge {
        changes: &'a [WeightChange],
        locked: &'a [u32],
    },
    Undo,
    Redo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WeightReview {
    pub current: u8,
    pub conflict: bool,
}

type WeightGroup = Vec<(usize, [u8; 4])>;
struct WeightPlan {
    review: Vec<WeightReview>,
    updates: WeightGroup,
}

// FLVER projections contain every vertex once in physical order. Only
// arbitrary scattered projections need a hash table for reverse lookup.
enum VertexIndex {
    Dense(usize),
    Sparse(HashMap<u32, usize>),
}

impl VertexIndex {
    fn get(&self, slot: u32) -> Option<usize> {
        match self {
            Self::Dense(len) => ((slot as usize) < *len).then_some(slot as usize),
            Self::Sparse(slots) => slots.get(&slot).copied(),
        }
    }
}

// Store palette indices rather than original bone ids. The spare u16 value
// represents an unused lane even when a real bone has the id u32::MAX.
const UNUSED: u16 = u16::MAX;

// Preserve exact division rounding while avoiding four divides per vertex.
const UNORM8: [f64; 256] = {
    let mut values = [0.0; 256];
    let mut i = 0;
    while i < values.len() {
        values[i] = i as f64 / 255.0;
        i += 1;
    }
    values
};

struct Vertex {
    slot: u32,
    bones: [u16; 4],
    local_points: [DVec3; 4],
    original: [u8; 4],
    weights: [u8; 4],
}

impl Vertex {
    fn bone_ids(&self, rig: &Rig) -> [Option<u32>; 4] {
        self.bones
            .map(|index| (index != UNUSED).then(|| rig.slot_id(usize::from(index))))
    }

    #[inline]
    fn point(&self, pose: &Pose) -> Result<DVec3, RigError> {
        let mut point = DVec3::ZERO;
        for i in 0..4 {
            if self.weights[i] != 0 {
                let bone = pose
                    .world
                    .get(usize::from(self.bones[i]))
                    .ok_or(RigError::MissingBone)?;
                point += bone.transform_point3(self.local_points[i])
                    * UNORM8[usize::from(self.weights[i])];
            }
        }
        Ok(point)
    }
}

pub struct SkinDraft {
    revision: String,
    rig: Arc<Rig>,
    stamp: StateStamp,
    index: VertexIndex,
    data: Vec<Vertex>,
    bind_mesh: Option<Arc<Mesh>>,
    changed: BTreeSet<u32>,
    changed_lanes: usize,
    history: VecDeque<WeightGroup>,
    redo: Vec<WeightGroup>,
    history_entries: usize,
}

impl SkinDraft {
    fn check_limits(revision: &str, rig: &Rig, len: usize) -> Result<(), RigError> {
        if revision.is_empty()
            || revision.len() > 1024
            || len > MAX_SKIN_VERTICES
            || rig.len() > usize::from(UNUSED)
        {
            return Err(RigError::Capacity);
        }
        Ok(())
    }

    pub fn new(
        revision: String,
        rig: Arc<Rig>,
        vertices: Vec<SkinVertex>,
    ) -> Result<Self, RigError> {
        Self::check_limits(&revision, &rig, vertices.len())?;
        let index = if vertices
            .iter()
            .enumerate()
            .all(|(i, v)| i == v.slot as usize)
        {
            VertexIndex::Dense(vertices.len())
        } else {
            VertexIndex::Sparse(HashMap::with_capacity(vertices.len()))
        };
        Self::compile(revision, rig, index, vertices.into_iter(), None)
    }

    /// Bind a Bridge projection in physical vertex order. The immutable bind mesh
    /// is both the source of positions and the only topology eligible for export.
    /// Projected joints are four little-endian u16 slots per vertex.
    pub fn bind_mesh(
        revision: String,
        rig: Arc<Rig>,
        mesh: Arc<Mesh>,
        weights: &[u8],
        joints: &[u8],
    ) -> Result<Self, RigError> {
        let len = mesh.positions().len();
        Self::check_limits(&revision, &rig, len)?;
        if weights.len() != len * 4 || joints.len() != len * 8 {
            return Err(RigError::UnsupportedWeights);
        }
        // Compile directly into the palette. No second vertex-sized input Vec.
        let vertices = mesh.positions().iter().enumerate().map(|(i, position)| {
            let weights = std::array::from_fn(|lane| weights[4 * i + lane]);
            let bones = std::array::from_fn(|lane| {
                let at = 8 * i + 2 * lane;
                (weights[lane] > 0)
                    .then(|| u32::from(u16::from_le_bytes([joints[at], joints[at + 1]])))
            });
            SkinVertex {
                slot: i as u32,
                position: position.map(f64::from),
                space: VertexSpace::BindModel,
                bones,
                weights,
            }
        });
        Self::compile(
            revision,
            rig,
            VertexIndex::Dense(len),
            vertices,
            Some(Arc::clone(&mesh)),
        )
    }

    fn compile(
        revision: String,
        rig: Arc<Rig>,
        mut index: VertexIndex,
        vertices: impl ExactSizeIterator<Item = SkinVertex>,
        bind_mesh: Option<Arc<Mesh>>,
    ) -> Result<Self, RigError> {
        let mut data = Vec::with_capacity(vertices.len());
        for vertex in vertices {
            if vertex.space == VertexSpace::BakedPreview {
                return Err(RigError::UnsupportedSpace);
            }
            if let VertexIndex::Sparse(slots) = &mut index {
                if slots.insert(vertex.slot, data.len()).is_some() {
                    return Err(RigError::UnsupportedWeights);
                }
            }
            if vertex.weights.into_iter().map(u16::from).sum::<u16>() != 255 {
                return Err(RigError::UnsupportedWeights);
            }
            let point = DVec3::from_array(vertex.position);
            if !point.is_finite() {
                return Err(RigError::InvalidTransform);
            }
            let mut bones = [UNUSED; 4];
            let mut local_points = [DVec3::ZERO; 4];
            for i in 0..4 {
                let Some(bone) = vertex.bones[i] else {
                    if vertex.weights[i] != 0 {
                        return Err(RigError::UnsupportedWeights);
                    }
                    continue;
                };
                let mapped = rig.index.get(&bone).copied().ok_or(RigError::MissingBone)?;
                bones[i] = mapped as u16;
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
            bind_mesh,
            changed: BTreeSet::new(),
            changed_lanes: 0,
            history: VecDeque::new(),
            redo: Vec::new(),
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
        self.index.get(slot).map(|i| self.data[i].weights)
    }

    pub fn bone_ids(&self, slot: u32) -> Option<[Option<u32>; 4]> {
        self.index
            .get(slot)
            .map(|i| self.data[i].bone_ids(&self.rig))
    }

    /// A stroke transfers encoded units between existing influences. Display
    /// corners that address the same physical vertex count once.
    pub fn transfer(
        &mut self,
        expected: StateStamp,
        slots: &[u32],
        donor: u8,
        receiver: u8,
        units: u8,
        locked: &[u32],
    ) -> Result<(), RigError> {
        self.edit_checked(
            expected,
            WeightOperation::Transfer {
                slots,
                donor,
                receiver,
                units,
                locked,
            },
            |_| Ok(()),
        )?;
        Ok(())
    }

    fn plan_transfer(
        &self,
        slots: &[u32],
        donor: u8,
        receiver: u8,
        units: u8,
        locked: &[u32],
    ) -> Result<WeightGroup, RigError> {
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
            let i = self.index.get(slot).ok_or(RigError::UnsupportedWeights)?;
            let vertex = &self.data[i];
            let ids = vertex.bone_ids(&self.rig);
            let (Some(donor_bone), Some(receiver_bone)) = (ids[from], ids[to]) else {
                return Err(RigError::UnsupportedWeights);
            };
            if locked.contains(&donor_bone) || locked.contains(&receiver_bone) {
                return Err(RigError::LockedInfluence);
            }
            // Editing a display bone may not split a pair of duplicate weight lanes.
            for (t, bone) in ids.iter().enumerate() {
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
        Ok(updates)
    }

    /// A weight vector is one normalized value. An overlapping local edit to
    /// any lane of that vector requires resolution, even if another lane agrees.
    fn plan_merge(&self, changes: &[WeightChange], locked: &[u32]) -> Result<WeightPlan, RigError> {
        if changes.is_empty() || changes.len() > MAX_WEIGHT_CHANGES || locked.len() > 4096 {
            return Err(RigError::Capacity);
        }
        let locked: BTreeSet<u32> = locked.iter().copied().collect();
        let mut staged = BTreeMap::new();
        for change in changes {
            let index = self
                .index
                .get(change.vertex)
                .ok_or(RigError::UnsupportedWeights)?;
            let v = &self.data[index];
            let ids = v.bone_ids(&self.rig);
            let lane = usize::from(change.lane);
            if lane >= 4
                || change.before == 0
                || change.after == 0
                || change.before == change.after
                || v.original[lane] != change.before
                || ids[lane] != Some(change.bone)
                || ids
                    .iter()
                    .filter(|&&bone| bone == Some(change.bone))
                    .count()
                    != 1
            {
                return Err(RigError::UnsupportedWeights);
            }
            if locked.contains(&change.bone) {
                return Err(RigError::LockedInfluence);
            }
            let weights = staged.entry(index).or_insert(v.original);
            if weights[lane] != change.before {
                return Err(RigError::UnsupportedWeights);
            }
            weights[lane] = change.after;
        }

        let mut updates = Vec::new();
        let mut conflicts = BTreeSet::new();
        let mut new_lanes = 0;
        for (index, target) in staged {
            if target.into_iter().map(u16::from).sum::<u16>() != 255 {
                return Err(RigError::UnsupportedWeights);
            }
            let v = &self.data[index];
            if v.weights == target {
                continue;
            }
            if v.weights != v.original {
                conflicts.insert(v.slot);
            } else {
                new_lanes += target
                    .iter()
                    .zip(v.original)
                    .filter(|(a, b)| **a != *b)
                    .count();
                updates.push((index, target));
            }
        }
        if self.changed_lanes + new_lanes > MAX_WEIGHT_CHANGES {
            return Err(RigError::Capacity);
        }
        let review = changes
            .iter()
            .map(|change| WeightReview {
                current: self.data[self.index.get(change.vertex).expect("validated slot")].weights
                    [usize::from(change.lane)],
                conflict: conflicts.contains(&change.vertex),
            })
            .collect();
        Ok(WeightPlan { review, updates })
    }

    pub fn review_weights(
        &self,
        expected: StateStamp,
        changes: &[WeightChange],
        locked: &[u32],
    ) -> Result<Vec<WeightReview>, RigError> {
        if expected != self.stamp {
            return Err(RigError::Stale);
        }
        Ok(self.plan_merge(changes, locked)?.review)
    }

    pub fn can_undo(&self) -> bool {
        !self.history.is_empty()
    }
    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo(&mut self, expected: StateStamp) -> Result<bool, RigError> {
        Ok(self
            .edit_checked(expected, WeightOperation::Undo, |_| Ok(()))?
            .is_some())
    }
    pub fn redo(&mut self, expected: StateStamp) -> Result<bool, RigError> {
        Ok(self
            .edit_checked(expected, WeightOperation::Redo, |_| Ok(()))?
            .is_some())
    }

    /// Validate the deformed preview before publishing a stroke or moving a
    /// history cursor. Rollback touches only the staged vertices.
    pub fn edit_checked<T>(
        &mut self,
        expected: StateStamp,
        operation: WeightOperation<'_>,
        project: impl FnOnce(&Self) -> Result<T, RigError>,
    ) -> Result<Option<T>, RigError> {
        if expected != self.stamp {
            return Err(RigError::Stale);
        }
        let mut updates = match operation {
            WeightOperation::Transfer {
                slots,
                donor,
                receiver,
                units,
                locked,
            } => self.plan_transfer(slots, donor, receiver, units, locked)?,
            WeightOperation::Merge { changes, locked } => {
                let plan = self.plan_merge(changes, locked)?;
                if plan.review.iter().any(|r| r.conflict) {
                    return Err(RigError::Conflict);
                }
                plan.updates
            }
            WeightOperation::Undo => self.history.back().cloned().unwrap_or_default(),
            WeightOperation::Redo => self.redo.last().cloned().unwrap_or_default(),
        };
        if updates.is_empty() {
            return Ok(None);
        }
        let serial = self.stamp.serial.checked_add(1).ok_or(RigError::Capacity)?;
        self.swap_group(&mut updates);
        if self.changed_lanes > MAX_WEIGHT_CHANGES {
            self.swap_group(&mut updates);
            return Err(RigError::Capacity);
        }
        let result = match project(self) {
            Ok(value) => value,
            Err(error) => {
                self.swap_group(&mut updates);
                return Err(error);
            }
        };
        self.stamp.serial = serial;
        if matches!(operation, WeightOperation::Undo) {
            self.history.pop_back();
            self.history_entries -= updates.len();
            self.redo.push(updates);
        } else {
            if matches!(operation, WeightOperation::Redo) {
                self.redo.pop();
            } else {
                self.redo.clear();
            }
            while self.history_entries + updates.len() > MAX_HISTORY_VERTICES {
                let Some(old) = self.history.pop_front() else {
                    break;
                };
                self.history_entries -= old.len();
            }
            self.history_entries += updates.len();
            self.history.push_back(updates);
        }
        Ok(Some(result))
    }

    fn swap_group(&mut self, group: &mut WeightGroup) {
        for (index, weights) in group {
            let prior = self.data[*index].weights;
            self.set_weights(*index, *weights);
            *weights = prior;
        }
    }

    pub fn is_dirty(&self) -> bool {
        !self.changed.is_empty()
    }

    pub fn changes(&self) -> Vec<WeightChange> {
        let mut result = Vec::with_capacity(self.changed_lanes);
        for &slot in &self.changed {
            let v = &self.data[self.index.get(slot).expect("dirty slot")];
            for (k, bone) in v.bone_ids(&self.rig).into_iter().enumerate() {
                if let Some(bone) = bone {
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
            let point = v.point(pose)?;
            if !point.is_finite() {
                output.clear();
                return Err(RigError::InvalidTransform);
            }
            output.push((v.slot, point.to_array()));
        }
        Ok(())
    }

    /// Project a dense skin into a staging buffer in original vertex order.
    /// Check f32 representability and accumulate the actual visible bounds in
    /// the same pass. A failed projection cannot change the displayed mesh.
    pub fn project_mesh(
        &self,
        pose: &Pose,
        root: [f64; 3],
        mesh: &mut Mesh,
        staging: &mut Vec<[f32; 3]>,
    ) -> Result<([f64; 3], [f64; 3]), RigError> {
        if pose.rig_id != self.rig.id {
            return Err(RigError::Stale);
        }
        if !matches!(self.index, VertexIndex::Dense(_)) || self.data.len() != mesh.positions().len()
        {
            return Err(RigError::UnsupportedSpace);
        }
        let offset = DVec3::from_array(root);
        let mut min = glam::Vec3::splat(f32::INFINITY);
        let mut max = glam::Vec3::splat(f32::NEG_INFINITY);
        staging.clear();
        staging.reserve_exact(self.data.len());
        for vertex in &self.data {
            let point = (vertex.point(pose)? + offset).as_vec3();
            if !point.is_finite() {
                return Err(RigError::InvalidTransform);
            }
            min = min.min(point);
            max = max.max(point);
            staging.push(point.to_array());
        }
        mesh.swap_validated_positions(staging);
        Ok((min.as_dvec3().to_array(), max.as_dvec3().to_array()))
    }

    fn set_weights(&mut self, index: usize, value: [u8; 4]) {
        let v = &mut self.data[index];
        for (i, next) in value.into_iter().enumerate() {
            self.changed_lanes -= usize::from(v.original[i] != v.weights[i]);
            self.changed_lanes += usize::from(v.original[i] != next);
        }
        v.weights = value;
        if v.original == value {
            self.changed.remove(&v.slot);
        } else {
            self.changed.insert(v.slot);
        }
    }
}
