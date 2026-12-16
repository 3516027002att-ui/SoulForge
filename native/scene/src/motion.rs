//! Deterministic source/target pose sampling. This reads explicit keyframes
//! and root provenance; it is not an HKX/TAE decoder or writer.

use crate::rig::{LocalPose, Pose, PoseScratch, Rig, RigError, normalize_rotation};
use glam::{DQuat, DVec3};
use std::collections::HashSet;
use std::sync::Arc;

const MAX_KEYS: usize = 1_000_000;
const MAX_DURATION: f64 = 36_000.0;
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MotionKey {
    pub time: f64,
    pub local: LocalPose,
}
pub struct BoneTrack {
    pub bone: u32,
    pub keys: Vec<MotionKey>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrackCoverage {
    MissingUsesRest,
    Partial,
}
pub struct RootKey {
    pub time: f64,
    pub position: [f64; 3],
}
pub enum RootTrack {
    Unknown,
    Absent,
    Samples(Vec<RootKey>),
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RootSample {
    Unknown,
    Known([f64; 3]),
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RootPolicy {
    InPlace,
    Copy(f64),
}

pub struct BoneMapping {
    pub source: u32,
    pub target: u32,
    /// Explicit basis from the source bone's frame into the target bone's frame.
    pub axes: [f64; 4],
    /// None keeps the target reference translation (including bone length).
    pub translation_scale: Option<f64>,
}

pub struct MotionClip {
    rig_id: u64,
    revision: String,
    duration: f64,
    tracks: Vec<Option<Vec<MotionKey>>>,
    coverage: TrackCoverage,
    root: RootTrack,
}
struct Binding {
    source_index: usize,
    target_index: usize,
    axes: DQuat,
    translation_scale: Option<f64>,
}
pub struct RetargetPlan {
    source: Arc<Rig>,
    target: Arc<Rig>,
    bindings: Vec<Binding>,
    root: RootPolicy,
}
pub struct MotionSample {
    pub time: f64,
    pub source: Pose,
    pub target: Pose,
    pub source_root: RootSample,
    pub target_root: RootSample,
    /// The preview retains target reference scale. No target exporter is implied.
    pub source_scale_changed: bool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FootMovement {
    pub horizontal_distance: f64,
    pub vertical_change: f64,
}

impl MotionClip {
    pub fn new(
        rig: &Rig,
        revision: String,
        duration: f64,
        tracks: Vec<BoneTrack>,
        coverage: TrackCoverage,
        root: RootTrack,
    ) -> Result<Self, RigError> {
        if revision.is_empty()
            || revision.len() > 1024
            || !duration.is_finite()
            || !(0.0..=MAX_DURATION).contains(&duration)
            || tracks.len() > rig.len()
        {
            return Err(RigError::InvalidClip);
        }
        let mut bound = vec![None; rig.len()];
        let mut count = 0usize;
        for track in tracks {
            let bone = rig
                .index
                .get(&track.bone)
                .copied()
                .ok_or(RigError::MissingBone)?;
            if bound[bone].is_some() {
                return Err(RigError::DuplicateBone);
            }
            count = count
                .checked_add(track.keys.len())
                .ok_or(RigError::Capacity)?;
            if count > MAX_KEYS {
                return Err(RigError::Capacity);
            }
            validate_times(track.keys.iter().map(|key| key.time), duration)?;
            let mut keys = track.keys;
            for key in &mut keys {
                key.local = key.local.normalized()?;
            }
            bound[bone] = Some(keys);
        }
        if let RootTrack::Samples(keys) = &root {
            if count.checked_add(keys.len()).is_none_or(|n| n > MAX_KEYS) {
                return Err(RigError::Capacity);
            }
            validate_times(keys.iter().map(|key| key.time), duration)?;
            if !keys.iter().flat_map(|key| key.position).all(f64::is_finite) {
                return Err(RigError::InvalidTransform);
            }
        }
        Ok(Self {
            rig_id: rig.id,
            revision,
            duration,
            tracks: bound,
            coverage,
            root,
        })
    }
    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn duration(&self) -> f64 {
        self.duration
    }

    fn validate_sample(&self, rig: &Rig, time: f64) -> Result<(), RigError> {
        if rig.id != self.rig_id {
            return Err(RigError::Stale);
        }
        if !time.is_finite() || !(0.0..=self.duration).contains(&time) {
            return Err(RigError::InvalidClip);
        }
        if self.coverage == TrackCoverage::Partial && self.tracks.iter().any(Option::is_none) {
            return Err(RigError::UnverifiedTrack);
        }
        Ok(())
    }

    fn sample_locals(&self, rig: &Rig, time: f64, output: &mut Vec<LocalPose>) {
        output.clear();
        output.extend(rig.local.iter().copied().zip(self.tracks.iter()).map(
            |(reference, track)| {
                let Some(keys) = track else {
                    return reference;
                };
                let (a, b, amount) = span(keys, time, |key| key.time);
                if amount == 0.0 {
                    return a.local;
                }
                let q0 = DQuat::from_array(a.local.rotation);
                let q1 = DQuat::from_array(b.local.rotation);
                LocalPose {
                    translation: blend(a.local.translation, b.local.translation, amount),
                    rotation: q0.slerp(q1, amount).to_array(),
                    scale: blend(a.local.scale, b.local.scale, amount),
                }
            },
        ));
    }

    fn root_at(&self, time: f64) -> RootSample {
        match &self.root {
            RootTrack::Unknown => RootSample::Unknown,
            RootTrack::Absent => RootSample::Known([0.0; 3]),
            RootTrack::Samples(keys) => {
                let (a, b, fraction) = span(keys, time, |key| key.time);
                RootSample::Known(blend(a.position, b.position, fraction))
            }
        }
    }
}

impl RetargetPlan {
    pub fn new(
        source: Arc<Rig>,
        target: Arc<Rig>,
        bones: Vec<BoneMapping>,
        root: RootPolicy,
    ) -> Result<Self, RigError> {
        if bones.is_empty() || bones.len() > source.len().min(target.len()) {
            return Err(RigError::MissingBone);
        }
        if matches!(root, RootPolicy::Copy(scale) if !valid_scale(scale)) {
            return Err(RigError::InvalidClip);
        }
        let mut sources = HashSet::with_capacity(bones.len());
        let mut targets = HashSet::with_capacity(bones.len());
        let mut bindings = Vec::with_capacity(bones.len());
        for mapping in bones {
            let source_index = source
                .index
                .get(&mapping.source)
                .copied()
                .ok_or(RigError::MissingBone)?;
            let target_index = target
                .index
                .get(&mapping.target)
                .copied()
                .ok_or(RigError::MissingBone)?;
            if !sources.insert(source_index) || !targets.insert(target_index) {
                return Err(RigError::DuplicateBone);
            }
            if mapping
                .translation_scale
                .is_some_and(|scale| !valid_scale(scale))
            {
                return Err(RigError::InvalidClip);
            }
            bindings.push(Binding {
                source_index,
                target_index,
                axes: normalize_rotation(mapping.axes)?,
                translation_scale: mapping.translation_scale,
            });
        }
        Ok(Self {
            source,
            target,
            bindings,
            root,
        })
    }

    pub fn sample(&self, clip: &MotionClip, time: f64) -> Result<MotionSample, RigError> {
        self.sample_with_scratch(clip, time, &mut MotionScratch::default())
    }

    /// Reuse caller-owned arrays between scrubs. Immutable poses remain valid
    /// while the corresponding frame is presented.
    pub fn sample_with_scratch(
        &self,
        clip: &MotionClip,
        time: f64,
        scratch: &mut MotionScratch,
    ) -> Result<MotionSample, RigError> {
        scratch.target_rig = None;
        clip.validate_sample(&self.source, time)?;
        clip.sample_locals(&self.source, time, &mut scratch.source);
        scratch.target.clear();
        scratch.target.extend(self.target.local.iter().copied());

        let mut source_scale_changed = false;
        for binding in &self.bindings {
            let source_ref = self.source.local[binding.source_index];
            let source_now = scratch.source[binding.source_index];
            let target = &mut scratch.target[binding.target_index];
            let delta = DQuat::from_array(source_ref.rotation).conjugate()
                * DQuat::from_array(source_now.rotation);
            let reoriented = binding.axes * delta * binding.axes.conjugate();
            target.rotation = (DQuat::from_array(target.rotation) * reoriented)
                .normalize()
                .to_array();
            if let Some(scale) = binding.translation_scale {
                let shift = DVec3::from_array(source_now.translation)
                    - DVec3::from_array(source_ref.translation);
                target.translation = (DVec3::from_array(target.translation)
                    + binding.axes * shift * scale)
                    .to_array();
            }
            source_scale_changed |= source_ref.scale != source_now.scale;
        }
        let source_root = clip.root_at(time);
        let target_root = match (source_root, self.root) {
            (RootSample::Unknown, _) => RootSample::Unknown,
            (RootSample::Known(_), RootPolicy::InPlace) => RootSample::Known([0.0; 3]),
            (RootSample::Known(source), RootPolicy::Copy(scale)) => {
                let target = source.map(|axis| axis * scale);
                if !target.into_iter().all(f64::is_finite) {
                    return Err(RigError::InvalidTransform);
                }
                RootSample::Known(target)
            }
        };
        let result = MotionSample {
            time,
            source: self
                .source
                .pose_with_scratch(&scratch.source, &mut scratch.source_world)?,
            target: self
                .target
                .pose_with_scratch(&scratch.target, &mut scratch.target_world)?,
            source_root,
            target_root,
            source_scale_changed,
        };
        scratch.target_rig = Some(self.target.id);
        Ok(result)
    }

    pub fn target_locals<'a>(
        &self,
        scratch: &'a MotionScratch,
    ) -> Result<&'a [LocalPose], RigError> {
        if scratch.target_rig != Some(self.target.id) {
            return Err(RigError::Stale);
        }
        Ok(&scratch.target)
    }

    /// Caller defines the foot bone, contact offset and time interval. This
    /// reports endpoint movement, not automatic contact detection.
    pub fn foot_movement(
        &self,
        clip: &MotionClip,
        bone: u32,
        point: [f64; 3],
        start: f64,
        end: f64,
    ) -> Result<FootMovement, RigError> {
        if end < start {
            return Err(RigError::InvalidClip);
        }
        let mut scratch = MotionScratch::default();
        let a = self.sample_with_scratch(clip, start, &mut scratch)?;
        let b = self.sample_with_scratch(clip, end, &mut scratch)?;
        let (RootSample::Known(first), RootSample::Known(last)) = (a.target_root, b.target_root)
        else {
            return Err(RigError::RootUnknown);
        };
        let a = DVec3::from_array(a.target.world_point(bone, point)?) + DVec3::from_array(first);
        let b = DVec3::from_array(b.target.world_point(bone, point)?) + DVec3::from_array(last);
        let delta = b - a;
        if !delta.is_finite() {
            return Err(RigError::InvalidTransform);
        }
        Ok(FootMovement {
            horizontal_distance: delta.x.hypot(delta.z),
            vertical_change: delta.y,
        })
    }
}

#[derive(Default)]
pub struct MotionScratch {
    source: Vec<LocalPose>,
    target: Vec<LocalPose>,
    source_world: PoseScratch,
    target_world: PoseScratch,
    target_rig: Option<u64>,
}

fn valid_scale(value: f64) -> bool {
    value.is_finite() && (0.0..=1e6).contains(&value)
}

fn validate_times(times: impl Iterator<Item = f64>, duration: f64) -> Result<(), RigError> {
    let mut previous = None;
    let mut count = 0;
    for time in times {
        if !time.is_finite()
            || !(0.0..=duration).contains(&time)
            || previous.map_or(time != 0.0, |last| time <= last)
        {
            return Err(RigError::InvalidClip);
        }
        previous = Some(time);
        count += 1;
    }
    if count == 0 || count > 1 && previous != Some(duration) {
        return Err(RigError::InvalidClip);
    }
    Ok(())
}

fn span<T>(keys: &[T], time: f64, key_time: impl Fn(&T) -> f64) -> (&T, &T, f64) {
    let split = keys.partition_point(|key| key_time(key) <= time);
    let before = &keys[split.saturating_sub(1)];
    let Some(after) = keys.get(split) else {
        return (before, before, 0.0);
    };
    let fraction = (time - key_time(before)) / (key_time(after) - key_time(before));
    (before, after, fraction)
}
fn blend(a: [f64; 3], b: [f64; 3], t: f64) -> [f64; 3] {
    std::array::from_fn(|i| (1.0 - t) * a[i] + t * b[i])
}
