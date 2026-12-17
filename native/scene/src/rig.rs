//! Skeletons and poses for an explicit standard local-TRS convention.
//! No inference from a bone label, no hidden scale inheritance fallback.

use crate::document::next_scene_id;
use glam::{DAffine3, DQuat, DVec3};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

const MAX_BONES: usize = 8192;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RigError {
    Capacity,
    InvalidTransform,
    MissingBone,
    DuplicateBone,
    Cycle,
    Stale,
    UnsupportedSpace,
    UnsupportedWeights,
    LockedInfluence,
    Conflict,
    InvalidClip,
    RootUnknown,
    UnverifiedTrack,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LocalPose {
    pub translation: [f64; 3],
    /// Explicit x, y, z, w ordering.
    pub rotation: [f64; 4],
    pub scale: [f64; 3],
}
impl LocalPose {
    pub const IDENTITY: Self = Self {
        translation: [0.0; 3],
        rotation: [0.0, 0.0, 0.0, 1.0],
        scale: [1.0; 3],
    };

    pub(crate) fn normalized(self) -> Result<Self, RigError> {
        if !self
            .translation
            .into_iter()
            .chain(self.scale)
            .all(f64::is_finite)
        {
            return Err(RigError::InvalidTransform);
        }
        Ok(Self {
            rotation: normalize_rotation(self.rotation)?.to_array(),
            ..self
        })
    }

    fn affine(self) -> DAffine3 {
        DAffine3::from_scale_rotation_translation(
            DVec3::from_array(self.scale),
            DQuat::from_array(self.rotation),
            DVec3::from_array(self.translation),
        )
    }
}

pub(crate) fn normalize_rotation(value: [f64; 4]) -> Result<DQuat, RigError> {
    let rotation = DQuat::from_array(value);
    let magnitude = rotation.length_squared();
    if !magnitude.is_finite() || magnitude < 1e-20 {
        return Err(RigError::InvalidTransform);
    }
    Ok(rotation.normalize())
}

pub struct BoneSlot {
    pub id: u32,
    pub parent: Option<u32>,
    pub reference: LocalPose,
}

pub struct Rig {
    pub(crate) id: u64,
    revision: String,
    pub(crate) index: Arc<HashMap<u32, usize>>,
    ids: Box<[u32]>,
    parents: Box<[Option<usize>]>,
    order: Box<[usize]>,
    pub(crate) local: Box<[LocalPose]>,
    reference_world: Arc<[DAffine3]>,
    pub(crate) inverse_reference: Box<[DAffine3]>,
}

pub struct Pose {
    pub(crate) rig_id: u64,
    index: Arc<HashMap<u32, usize>>,
    pub(crate) world: Arc<[DAffine3]>,
}

/// Reuse the most recent world buffer when its pose has expired. A displayed
/// pose can keep one buffer alive during the next sample. Callers retaining
/// more snapshots keep their own immutable allocations, never a mutable alias.
#[derive(Default)]
pub(crate) struct PoseScratch {
    current: Arc<[DAffine3]>,
    spare: Arc<[DAffine3]>,
}

impl PoseScratch {
    fn fill(&mut self, rig: &Rig, local: &[LocalPose]) -> Result<Arc<[DAffine3]>, RigError> {
        if self.current.len() != rig.len() || Arc::get_mut(&mut self.current).is_none() {
            std::mem::swap(&mut self.current, &mut self.spare);
        }
        if self.current.len() != rig.len() || Arc::get_mut(&mut self.current).is_none() {
            self.current = std::iter::repeat_n(DAffine3::IDENTITY, rig.len()).collect();
        }
        let world = Arc::get_mut(&mut self.current).ok_or(RigError::Stale)?;
        fill_world(&rig.parents, &rig.order, local, world)?;
        Ok(Arc::clone(&self.current))
    }
}

impl Rig {
    pub fn new(revision: String, definitions: Vec<BoneSlot>) -> Result<Self, RigError> {
        if revision.is_empty()
            || revision.len() > 1024
            || definitions.is_empty()
            || definitions.len() > MAX_BONES
        {
            return Err(RigError::Capacity);
        }
        let count = definitions.len();
        let mut index = HashMap::with_capacity(count);
        let mut ids = Vec::with_capacity(count);
        for (i, bone) in definitions.iter().enumerate() {
            if index.insert(bone.id, i).is_some() {
                return Err(RigError::DuplicateBone);
            }
            ids.push(bone.id);
        }
        let mut local = Vec::with_capacity(count);
        let mut parents = Vec::with_capacity(count);
        let mut children = vec![Vec::new(); count];
        let mut ready = VecDeque::new();
        for (i, bone) in definitions.into_iter().enumerate() {
            let reference = bone.reference.normalized()?;
            if reference
                .scale
                .into_iter()
                .any(|component| component.abs() < 1e-16)
            {
                return Err(RigError::InvalidTransform);
            }
            local.push(reference);
            let parent = bone
                .parent
                .map(|id| index.get(&id).copied().ok_or(RigError::MissingBone))
                .transpose()?;
            parents.push(parent);
            if let Some(parent) = parent {
                children[parent].push(i);
            } else {
                ready.push_back(i);
            }
        }
        let mut order = Vec::with_capacity(count);
        while let Some(i) = ready.pop_front() {
            order.push(i);
            ready.extend(children[i].iter().copied());
        }
        if order.len() != count {
            return Err(RigError::Cycle);
        }

        let mut reference_world = vec![DAffine3::IDENTITY; count];
        fill_world(&parents, &order, &local, &mut reference_world)?;
        let mut inverse_reference = Vec::with_capacity(count);
        for matrix in &reference_world {
            let inverse = matrix.inverse();
            if !inverse.is_finite() {
                return Err(RigError::InvalidTransform);
            }
            inverse_reference.push(inverse);
        }
        Ok(Self {
            id: next_scene_id().map_err(|_| RigError::Capacity)?,
            revision,
            index: Arc::new(index),
            ids: ids.into(),
            parents: parents.into(),
            order: order.into(),
            local: local.into(),
            reference_world: reference_world.into(),
            inverse_reference: inverse_reference.into(),
        })
    }
    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn len(&self) -> usize {
        self.local.len()
    }
    pub fn is_empty(&self) -> bool {
        self.local.is_empty()
    }
    pub fn local_reference(&self, bone: u32) -> Option<LocalPose> {
        self.index.get(&bone).map(|index| self.local[*index])
    }
    pub fn slots(&self) -> impl Iterator<Item = BoneSlot> + '_ {
        self.ids
            .iter()
            .copied()
            .enumerate()
            .map(|(i, id)| BoneSlot {
                id,
                parent: self.parents[i].map(|p| self.ids[p]),
                reference: self.local[i],
            })
    }
    /// Match by original id. Reordered rows and the two signs of a unit
    /// quaternion are equivalent. Translation and scale must round trip exactly.
    pub fn same_reference(&self, other: &Self) -> bool {
        self.revision == other.revision
            && self.len() == other.len()
            && self.slots().all(|slot| {
                let Some(&index) = other.index.get(&slot.id) else {
                    return false;
                };
                let a = slot.reference;
                let b = other.local[index];
                if other.parents[index].map(|i| other.ids[i]) != slot.parent
                    || a.translation != b.translation
                    || a.scale != b.scale
                {
                    return false;
                }
                // JSON serialization and a second normalization can change the last bits.
                let qa = DQuat::from_array(a.rotation);
                let qb = DQuat::from_array(b.rotation);
                let epsilon = 8.0 * f64::EPSILON;
                qa.abs_diff_eq(qb, epsilon) || qa.abs_diff_eq(-qb, epsilon)
            })
    }

    /// Dense palette indices in parent-before-child order.
    pub(crate) fn hierarchy(&self) -> impl Iterator<Item = (usize, Option<usize>)> + '_ {
        self.order.iter().map(|&i| (i, self.parents[i]))
    }

    pub(crate) fn slot_id(&self, index: usize) -> u32 {
        self.ids[index]
    }

    pub fn is_root(&self, bone: u32) -> bool {
        self.index
            .get(&bone)
            .is_some_and(|i| self.parents[*i].is_none())
    }

    pub fn reference_pose(&self) -> Pose {
        Pose {
            rig_id: self.id,
            index: Arc::clone(&self.index),
            world: Arc::clone(&self.reference_world),
        }
    }

    pub fn pose(&self, updates: &[(u32, LocalPose)]) -> Result<Pose, RigError> {
        if updates.len() > self.len() {
            return Err(RigError::Capacity);
        }
        let mut local = self.local.to_vec();
        let mut seen = HashSet::with_capacity(updates.len());
        for (bone, value) in updates {
            let i = self.index.get(bone).copied().ok_or(RigError::MissingBone)?;
            if !seen.insert(i) {
                return Err(RigError::DuplicateBone);
            }
            local[i] = value.normalized()?;
        }
        self.pose_from_locals(&local)
    }

    pub(crate) fn pose_from_locals(&self, local: &[LocalPose]) -> Result<Pose, RigError> {
        self.pose_with_scratch(local, &mut PoseScratch::default())
    }

    pub(crate) fn pose_with_scratch(
        &self,
        local: &[LocalPose],
        scratch: &mut PoseScratch,
    ) -> Result<Pose, RigError> {
        Ok(Pose {
            rig_id: self.id,
            index: Arc::clone(&self.index),
            world: scratch.fill(self, local)?,
        })
    }
}

impl Pose {
    pub fn world_point(&self, bone: u32, position: [f64; 3]) -> Result<[f64; 3], RigError> {
        let i = self
            .index
            .get(&bone)
            .copied()
            .ok_or(RigError::MissingBone)?;
        let point = self.world[i].transform_point3(DVec3::from_array(position));
        if !point.is_finite() {
            return Err(RigError::InvalidTransform);
        }
        Ok(point.to_array())
    }
}

fn fill_world(
    parent: &[Option<usize>],
    order: &[usize],
    local: &[LocalPose],
    world: &mut [DAffine3],
) -> Result<(), RigError> {
    if local.len() != parent.len() || local.len() != world.len() {
        return Err(RigError::MissingBone);
    }
    for &i in order {
        // The parent's accumulated transform is applied once.
        let child = local[i].affine();
        world[i] = parent[i].map_or(child, |p| world[p] * child);
        if !world[i].is_finite() {
            return Err(RigError::InvalidTransform);
        }
    }
    Ok(())
}
