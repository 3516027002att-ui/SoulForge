//! Portable map exchange. Session mounts and live scene stamps never come
//! from the file. Only the currently active view can supply them.
use crate::NativeScene;
use crate::wire::*;
use napi::Result;
use napi_derive::napi;
use soulforge_scene::{Change, FrozenMapDraft, MAX_COOPERATIVE_FIELDS, SourceLayer};

const KIND: &str = "soulforge-map-draft";

#[napi(object)]
pub struct NativeDraftSource {
    pub resource: String,
    pub layer: String,
    pub revision: String,
    pub outer_revision: Option<String>,
}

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
            source: NativeDraftSource {
                resource: source.resource,
                revision: source.revision,
                layer: match source.layer {
                    SourceLayer::Base => "base",
                    SourceLayer::Overlay => "overlay",
                    SourceLayer::Project => "project",
                }
                .into(),
                outer_revision: source.outer_revision,
            },
            changes: draft.changes.into_iter().map(Into::into).collect(),
        }
    }
}

// Receiving a JS number as a napi u32 would silently truncate or wrap it.
fn bits(value: f64) -> Result<u32> {
    let encoded = value as u32;
    if f64::from(encoded) != value {
        return Err(invalid("InvalidValue"));
    }
    Ok(encoded)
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
        let source = NativeSource {
            mount: host.scene.source().mount.clone(),
            resource: self.source.resource,
            revision: self.source.revision,
            layer: self.source.layer,
            outer_revision: self.source.outer_revision,
        };
        let changes = self
            .changes
            .into_iter()
            .map(|change| {
                Ok(Change {
                    key: change.key.try_into()?,
                    field: decode_field(&change.field)?,
                    before: bits(change.before)?,
                    after: bits(change.after)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(FrozenMapDraft {
            source: source.try_into()?,
            edit,
            changes,
        })
    }
}
