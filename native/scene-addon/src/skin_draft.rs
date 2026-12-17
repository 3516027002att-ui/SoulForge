//! Portable sparse edits to confirmed UNORM8 FLVER slots.
use crate::NativeScene;
use crate::wire::{NativeDraftSource, exact_u8, exact_u32, invalid};
use napi::{Error, Result};
use napi_derive::napi;
use soulforge_scene::{Family, MAX_WEIGHT_CHANGES, WeightChange, WeightReview};

const KIND: &str = "soulforge-skin-draft";

#[napi(object)]
pub struct NativeWeightChange {
    pub vertex: f64,
    pub lane: f64,
    pub bone: f64,
    pub before: f64,
    pub after: f64,
}

impl From<WeightChange> for NativeWeightChange {
    fn from(value: WeightChange) -> Self {
        Self {
            vertex: value.vertex.into(),
            lane: value.lane.into(),
            bone: value.bone.into(),
            before: value.before.into(),
            after: value.after.into(),
        }
    }
}

impl TryFrom<NativeWeightChange> for WeightChange {
    type Error = Error;
    fn try_from(value: NativeWeightChange) -> Result<Self> {
        Ok(Self {
            vertex: exact_u32(value.vertex)?,
            lane: exact_u8(value.lane)?,
            bone: exact_u32(value.bone)?,
            before: exact_u8(value.before)?,
            after: exact_u8(value.after)?,
        })
    }
}

#[napi(object)]
pub struct NativeWeightReview {
    pub current: u32,
    pub conflict: bool,
}

impl From<WeightReview> for NativeWeightReview {
    fn from(value: WeightReview) -> Self {
        Self {
            current: value.current.into(),
            conflict: value.conflict,
        }
    }
}

#[napi(object)]
pub struct NativeSkinDraft {
    pub kind: String,
    pub schema: f64,
    pub source: NativeDraftSource,
    pub mesh: f64,
    pub face_set: f64,
    pub weights: Vec<NativeWeightChange>,
}

pub(crate) fn surface(host: &NativeScene) -> Result<(u32, u32)> {
    let draw = host.skin_view()?.draw;
    let key = host.draws[draw].key;
    let face_set = host
        .surface_ordinals
        .as_ref()
        .and_then(|sets| sets.get(draw))
        .ok_or_else(|| invalid("UnsupportedField"))?;
    if key.family != Family::Model {
        return Err(invalid("UnsupportedField"));
    }
    let mesh = u32::try_from(key.offset).map_err(|_| invalid("InvalidIdentity"))?;
    Ok((mesh, *face_set))
}

impl NativeSkinDraft {
    pub(crate) fn capture(host: &NativeScene) -> Result<Self> {
        let (mesh, face_set) = surface(host)?;
        let weights = host.skin_draft();
        if weights.is_empty() || weights.len() > MAX_WEIGHT_CHANGES {
            return Err(invalid("InvalidValue"));
        }
        Ok(Self {
            kind: KIND.into(),
            schema: 1.0,
            source: NativeDraftSource::from(host.scene.source()),
            mesh: mesh.into(),
            face_set: face_set.into(),
            weights,
        })
    }

    pub(crate) fn bind(self, host: &NativeScene) -> Result<Vec<WeightChange>> {
        if self.kind != KIND || self.schema != 1.0 {
            return Err(invalid("InvalidValue"));
        }
        if self.weights.is_empty() || self.weights.len() > MAX_WEIGHT_CHANGES {
            return Err(invalid("Capacity"));
        }
        self.source.bind(host.scene.source())?;
        if (exact_u32(self.mesh)?, exact_u32(self.face_set)?) != surface(host)? {
            return Err(invalid("StaleState"));
        }
        self.weights.into_iter().map(TryInto::try_into).collect()
    }
}
