//! Portable map exchange. Session mounts and live scene stamps never come
//! from the file. Only the currently active view can supply them.
use crate::NativeScene;
use crate::wire::*;
use napi::Result;
use napi_derive::napi;
use soulforge_scene::{Change, FrozenMapDraft, MAX_COOPERATIVE_FIELDS};

const KIND: &str = "soulforge-map-draft";

#[napi(object)]
pub struct NativeChange {
    pub key: NativeKey,
    pub field: String,
    pub before: f64,
    pub after: f64,
}

impl From<Change> for NativeChange {
    fn from(change: Change) -> Self {
        Self {
            key: change.key.into(),
            field: field_name(change.field),
            before: change.before.into(),
            after: change.after.into(),
        }
    }
}

#[napi(object)]
pub struct NativeMapDraft {
    pub kind: String,
    pub schema: f64,
    pub source: NativeDraftSource,
    pub changes: Vec<NativeChange>,
}

impl From<FrozenMapDraft> for NativeMapDraft {
    fn from(draft: FrozenMapDraft) -> Self {
        let source = draft.source;
        Self {
            kind: KIND.into(),
            schema: 1.0,
            source: NativeDraftSource::from(&source),
            changes: draft.changes.into_iter().map(Into::into).collect(),
        }
    }
}

impl NativeMapDraft {
    pub(crate) fn bind(self, host: &NativeScene, stamp: NativeStamp) -> Result<FrozenMapDraft> {
        if host.surface_ordinals.is_some() {
            return Err(invalid("UnsupportedField"));
        }
        let edit = stamp.try_into()?;
        host.assert_current(edit)?;
        if self.kind != KIND || self.schema != 1.0 {
            return Err(invalid("InvalidValue"));
        }
        if self.changes.len() > MAX_COOPERATIVE_FIELDS {
            return Err(invalid("Capacity"));
        }
        let source = self.source.bind(host.scene.source())?;
        let changes = self
            .changes
            .into_iter()
            .map(|change| {
                Ok(Change {
                    key: change.key.try_into()?,
                    field: decode_field(&change.field)?,
                    before: exact_u32(change.before)?,
                    after: exact_u32(change.after)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(FrozenMapDraft {
            source,
            edit,
            changes,
        })
    }
}
