//! The Node ABI only translates a confirmed motion project to the scene kernel.

use crate::wire::{invalid, rejected};
use napi::Result;
use napi_derive::napi;
use soulforge_scene::{
    BoneMapping, BoneSlot, BoneTrack, LocalPose, MotionClip, MotionKey, MotionSample,
    MotionScratch, RetargetPlan, Rig, RigError, RootKey, RootPolicy, RootSample, RootTrack,
    TrackCoverage,
};
use std::sync::Arc;

#[napi(object)]
pub struct NativeLocalPose {
    pub translation: Vec<f64>,
    pub rotation: Vec<f64>,
    pub scale: Vec<f64>,
}
fn array<const N: usize>(data: Vec<f64>) -> Result<[f64; N]> {
    data.try_into().map_err(|_| invalid("InvalidVectorLength"))
}
fn slot(value: f64) -> Result<u32> {
    if value >= 0.0 && value <= f64::from(u32::MAX) && value.fract() == 0.0 {
        Ok(value as u32)
    } else {
        Err(invalid("InvalidBoneSlot"))
    }
}
impl TryFrom<NativeLocalPose> for LocalPose {
    type Error = napi::Error;
    fn try_from(value: NativeLocalPose) -> Result<Self> {
        Ok(Self {
            translation: array(value.translation)?,
            rotation: array(value.rotation)?,
            scale: array(value.scale)?,
        })
    }
}
impl From<LocalPose> for NativeLocalPose {
    fn from(value: LocalPose) -> Self {
        Self {
            translation: value.translation.to_vec(),
            rotation: value.rotation.to_vec(),
            scale: value.scale.to_vec(),
        }
    }
}

#[napi(object)]
pub struct NativeMotionBone {
    pub slot: f64,
    pub parent: Option<f64>,
    pub reference: NativeLocalPose,
}
#[napi(object)]
pub struct NativeMotionRig {
    pub revision: String,
    pub bones: Vec<NativeMotionBone>,
}
impl NativeMotionRig {
    fn rig(self) -> Result<Arc<Rig>> {
        let rows = self
            .bones
            .into_iter()
            .map(|bone| {
                let id = slot(bone.slot)?;
                let parent = bone.parent.map(slot).transpose()?;
                Ok(BoneSlot {
                    id,
                    parent,
                    reference: bone.reference.try_into()?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Arc::new(Rig::new(self.revision, rows).map_err(rejected)?))
    }
}

#[napi(object)]
pub struct NativeMotionKey {
    pub time: f64,
    pub local: NativeLocalPose,
}
#[napi(object)]
pub struct NativeMotionTrack {
    pub bone: f64,
    pub keys: Vec<NativeMotionKey>,
}
#[napi(object)]
pub struct NativeRootKey {
    pub time: f64,
    pub position: Vec<f64>,
}
#[napi(object)]
pub struct NativeRootTrack {
    pub kind: String,
    pub keys: Option<Vec<NativeRootKey>>,
}
impl NativeRootTrack {
    fn root(self) -> Result<RootTrack> {
        match (self.kind.as_str(), self.keys) {
            ("unknown", None) => Ok(RootTrack::Unknown),
            ("absent", None) => Ok(RootTrack::Absent),
            ("samples", Some(keys)) => Ok(RootTrack::Samples(
                keys.into_iter()
                    .map(|key| {
                        Ok(RootKey {
                            time: key.time,
                            position: array(key.position)?,
                        })
                    })
                    .collect::<Result<Vec<_>>>()?,
            )),
            _ => Err(invalid("InvalidRootTrack")),
        }
    }
}
#[napi(object)]
pub struct NativeMotionClip {
    pub revision: String,
    pub duration: f64,
    pub missing_uses_rest: bool,
    pub tracks: Vec<NativeMotionTrack>,
    pub root: NativeRootTrack,
}
impl NativeMotionClip {
    fn clip(self, rig: &Rig) -> Result<MotionClip> {
        let tracks = self
            .tracks
            .into_iter()
            .map(|track| {
                let keys = track
                    .keys
                    .into_iter()
                    .map(|key| {
                        Ok(MotionKey {
                            time: key.time,
                            local: key.local.try_into()?,
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                Ok(BoneTrack {
                    bone: slot(track.bone)?,
                    keys,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        MotionClip::new(
            rig,
            self.revision,
            self.duration,
            tracks,
            if self.missing_uses_rest {
                TrackCoverage::MissingUsesRest
            } else {
                TrackCoverage::Partial
            },
            self.root.root()?,
        )
        .map_err(rejected)
    }
}
#[napi(object)]
pub struct NativeBoneMapping {
    pub source: f64,
    pub target: f64,
    pub axes: Vec<f64>,
    pub translation_scale: Option<f64>,
}
#[napi(object)]
pub struct NativeRootPolicy {
    pub kind: String,
    pub scale: Option<f64>,
}
#[napi(object)]
pub struct NativeMotionProject {
    pub schema: f64,
    pub source: NativeMotionRig,
    pub target: NativeMotionRig,
    pub clip: NativeMotionClip,
    pub mappings: Vec<NativeBoneMapping>,
    pub root_policy: NativeRootPolicy,
}
#[napi(object)]
pub struct NativeFootRequest {
    pub bone: f64,
    pub point: Vec<f64>,
    pub start: f64,
    pub end: f64,
}
#[napi(object)]
pub struct NativeFootMeasurement {
    pub horizontal_distance: f64,
    pub vertical_change: f64,
}
#[napi(object)]
pub struct NativeSampledBone {
    pub slot: u32,
    pub parent: Option<u32>,
    pub joint: Vec<f64>,
    pub local: NativeLocalPose,
}
#[napi(object)]
pub struct NativeMotionFrame {
    pub time: f64,
    pub target: Vec<NativeSampledBone>,
    pub root_status: String,
    pub target_root: Option<Vec<f64>>,
    pub source_scale_changed: bool,
}
#[napi(object)]
pub struct NativeMotionResult {
    pub kind: String,
    pub source_revision: String,
    pub target_revision: String,
    pub clip_revision: String,
    pub duration: f64,
    pub frames: Vec<NativeMotionFrame>,
    pub foot: Option<NativeFootMeasurement>,
    pub foot_unavailable: Option<String>,
}

#[napi]
pub struct NativeMotion {
    plan: RetargetPlan,
    clip: MotionClip,
    target_slots: Vec<(u32, Option<u32>)>,
    source_revision: String,
    target_revision: String,
    scratch: MotionScratch,
}
impl NativeMotion {
    pub(crate) fn bind(project: NativeMotionProject, resident: Option<Arc<Rig>>) -> Result<Self> {
        if project.schema != 1.0 {
            return Err(invalid("MotionSchema"));
        }
        let source = project.source.rig()?;
        let candidate = project.target.rig()?;
        // An identical revision alone cannot authorize a different rest pose.
        // Use the resident rig id for deformation, never the imported rig id.
        let target = if let Some(active) = resident {
            if !active.same_reference(&candidate) {
                return Err(invalid("IncompatibleRig"));
            }
            active
        } else {
            candidate
        };
        let target_slots = target.slots().map(|bone| (bone.id, bone.parent)).collect();
        let source_revision = source.revision().to_owned();
        let target_revision = target.revision().to_owned();
        let clip = project.clip.clip(&source)?;
        let mappings = project
            .mappings
            .into_iter()
            .map(|mapping| {
                Ok(BoneMapping {
                    source: slot(mapping.source)?,
                    target: slot(mapping.target)?,
                    axes: array(mapping.axes)?,
                    translation_scale: mapping.translation_scale,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let root = match (project.root_policy.kind.as_str(), project.root_policy.scale) {
            ("in-place", None) => RootPolicy::InPlace,
            ("copy", Some(scale)) => RootPolicy::Copy(scale),
            _ => return Err(invalid("InvalidRootPolicy")),
        };
        let plan = RetargetPlan::new(source, target, mappings, root).map_err(rejected)?;
        Ok(Self {
            plan,
            clip,
            target_slots,
            source_revision,
            target_revision,
            scratch: MotionScratch::default(),
        })
    }

    pub(crate) fn sample_pose(&mut self, time: f64) -> Result<MotionSample> {
        self.plan
            .sample_with_scratch(&self.clip, time, &mut self.scratch)
            .map_err(rejected)
    }

    pub(crate) fn preview(&self, sample: &MotionSample, place_root: bool) -> NativeSkinMotion {
        let root = |value| match value {
            RootSample::Known(v) => Some(v.to_vec()),
            RootSample::Unknown => None,
        };
        NativeSkinMotion {
            source_revision: self.source_revision.clone(),
            target_revision: self.target_revision.clone(),
            clip_revision: self.clip.revision().to_owned(),
            duration: self.clip.duration(),
            time: sample.time,
            root_status: match sample.target_root {
                RootSample::Unknown => "unknown",
                RootSample::Known(_) => "known",
            }
            .into(),
            source_root: root(sample.source_root),
            target_root: root(sample.target_root),
            place_root,
            source_scale_changed: sample.source_scale_changed,
        }
    }
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeSkinMotion {
    pub source_revision: String,
    pub target_revision: String,
    pub clip_revision: String,
    pub duration: f64,
    pub time: f64,
    pub root_status: String,
    pub source_root: Option<Vec<f64>>,
    pub target_root: Option<Vec<f64>>,
    pub place_root: bool,
    pub source_scale_changed: bool,
}

#[napi]
impl NativeMotion {
    #[napi(constructor)]
    pub fn open(project: NativeMotionProject) -> Result<Self> {
        Self::bind(project, None)
    }

    #[napi]
    pub fn sample(
        &mut self,
        times: Vec<f64>,
        foot: Option<NativeFootRequest>,
    ) -> Result<NativeMotionResult> {
        if times.is_empty()
            || times.len() > 256
            || times.len().saturating_mul(self.target_slots.len()) > 65_536
        {
            return Err(invalid("Capacity"));
        }
        let mut frames = Vec::with_capacity(times.len());
        for time in times {
            let sample = self.sample_pose(time)?;
            let target = self
                .target_slots
                .iter()
                .copied()
                .zip(
                    self.plan
                        .target_locals(&self.scratch)
                        .map_err(rejected)?
                        .iter()
                        .copied(),
                )
                .map(|((slot, parent), local)| {
                    Ok(NativeSampledBone {
                        slot,
                        parent,
                        joint: sample
                            .target
                            .world_point(slot, [0.0; 3])
                            .map_err(rejected)?
                            .to_vec(),
                        local: local.into(),
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let (root_status, target_root) = match sample.target_root {
                RootSample::Unknown => ("unknown", None),
                RootSample::Known(value) => ("known", Some(value.to_vec())),
            };
            frames.push(NativeMotionFrame {
                time,
                target,
                root_status: root_status.into(),
                target_root,
                source_scale_changed: sample.source_scale_changed,
            });
        }
        let (foot, foot_unavailable) = match foot {
            Some(foot) => match self.plan.foot_movement(
                &self.clip,
                slot(foot.bone)?,
                array(foot.point)?,
                foot.start,
                foot.end,
            ) {
                Ok(value) => (
                    Some(NativeFootMeasurement {
                        horizontal_distance: value.horizontal_distance,
                        vertical_change: value.vertical_change,
                    }),
                    None,
                ),
                Err(RigError::RootUnknown) => (None, Some("root-unknown".into())),
                Err(error) => return Err(rejected(error)),
            },
            None => (None, None),
        };
        Ok(NativeMotionResult {
            kind: "retargeted-projection".into(),
            source_revision: self.source_revision.clone(),
            target_revision: self.target_revision.clone(),
            clip_revision: self.clip.revision().to_owned(),
            duration: self.clip.duration(),
            frames,
            foot,
            foot_unavailable,
        })
    }
}
