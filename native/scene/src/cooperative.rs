//! A strictly in-process offline rehearsal receiver. It owns a disposable
//! copy-on-edit projection of the already-open source.
//! No OS process, transport or file API.
use crate::document::next_scene_id;
use crate::{Change, Family, Field, ObjectKey, Scene, Source, StateStamp, Transform};
use std::collections::{HashMap, HashSet};

pub const MAX_COOPERATIVE_FIELDS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RehearsalError {
    Capacity,
    Empty,
    Stale,
    Unsupported,
    Conflict,
    DuplicateField,
    InvalidValue,
}
#[derive(Clone)]
pub struct FrozenMapDraft {
    pub source: Source,
    pub edit: StateStamp,
    pub changes: Vec<Change>,
}

impl FrozenMapDraft {
    pub fn capture(scene: &Scene, expected: StateStamp) -> Result<Self, RehearsalError> {
        scene
            .validate(expected)
            .map_err(|_| RehearsalError::Stale)?;
        let changes = scene.draft_changes();
        if changes.is_empty() {
            return Err(RehearsalError::Empty);
        }
        if changes.len() > MAX_COOPERATIVE_FIELDS {
            return Err(RehearsalError::Capacity);
        }
        Ok(Self {
            source: scene.source().clone(),
            edit: expected,
            changes,
        })
    }
}

impl Scene {
    /// Compare incoming fields to this session without touching it. The same
    /// disposable receiver validates physical slots, source versions and bits
    /// for both a review and the eventual one-step merge.
    pub fn review_map_draft(&self, draft: &FrozenMapDraft) -> Result<Vec<u32>, RehearsalError> {
        let mut sandbox = OfflineSandbox::from_scene(self, draft.edit)?;
        sandbox.apply(draft)?;
        draft
            .changes
            .iter()
            .map(|change| {
                self.transform(change.key)
                    .and_then(|transform| transform.get(change.field))
                    .map(f32::to_bits)
                    .ok_or(RehearsalError::Conflict)
            })
            .collect()
    }
}

pub struct OfflineSandbox<'a> {
    instance: u64,
    source: &'a Scene,
    edit: StateStamp,
    transforms: HashMap<ObjectKey, Transform>,
    generation: u64,
    applied: Option<Vec<Change>>,
    consumed: bool,
}

#[derive(Clone, Copy)]
pub struct SandboxReceipt {
    instance: u64,
    generation: u64,
    pub fields: usize,
}
pub struct RehearsalEvidence {
    pub fields: usize,
    pub applied_readback: usize,
    pub restored_readback: usize,
}

impl<'a> OfflineSandbox<'a> {
    pub fn from_scene(scene: &'a Scene, expected: StateStamp) -> Result<Self, RehearsalError> {
        scene
            .validate(expected)
            .map_err(|_| RehearsalError::Stale)?;
        Ok(Self {
            instance: next_scene_id().map_err(|_| RehearsalError::Capacity)?,
            source: scene,
            edit: expected,
            transforms: HashMap::new(),
            generation: 0,
            applied: None,
            consumed: false,
        })
    }

    pub fn sample_bits(&self, object: ObjectKey, field: Field) -> Option<u32> {
        self.transforms
            .get(&object)
            .copied()
            .or_else(|| self.source.original_transform(object))?
            .get(field)
            .map(f32::to_bits)
    }

    /// Stage only edited objects; publish nothing until all fields compare.
    /// No auto-replay: a fresh rehearsal creates a fresh disposable sandbox.
    pub fn apply(&mut self, draft: &FrozenMapDraft) -> Result<SandboxReceipt, RehearsalError> {
        if self.consumed || &draft.source != self.source.source() || draft.edit != self.edit {
            return Err(RehearsalError::Stale);
        }
        if draft.changes.is_empty() {
            return Err(RehearsalError::Empty);
        }
        if draft.changes.len() > MAX_COOPERATIVE_FIELDS {
            return Err(RehearsalError::Capacity);
        }
        let mut unique = HashSet::with_capacity(draft.changes.len());
        let mut staged = HashMap::new();
        for change in &draft.changes {
            if !matches!(change.key.family, Family::Part | Family::Region) {
                return Err(RehearsalError::Unsupported);
            }
            if !f32::from_bits(change.after).is_finite() || change.before == change.after {
                return Err(RehearsalError::InvalidValue);
            }
            if !unique.insert((change.key, change.field)) {
                return Err(RehearsalError::DuplicateField);
            }
            let transform = match staged.entry(change.key) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                    self.source
                        .original_transform(change.key)
                        .ok_or(RehearsalError::Conflict)?,
                ),
            };
            if transform.get(change.field).map(f32::to_bits) != Some(change.before) {
                return Err(RehearsalError::Conflict);
            }
            transform.set(change.field, f32::from_bits(change.after));
        }
        self.transforms = staged;
        self.consumed = true;
        self.applied = Some(draft.changes.clone());
        self.generation = 1;
        Ok(SandboxReceipt {
            instance: self.instance,
            generation: self.generation,
            fields: draft.changes.len(),
        })
    }

    pub fn revert(&mut self, receipt: SandboxReceipt) -> Result<(), RehearsalError> {
        if receipt.instance != self.instance || receipt.generation != self.generation {
            return Err(RehearsalError::Stale);
        }
        let changes = self.applied.as_ref().ok_or(RehearsalError::Stale)?;
        for change in changes {
            if self.sample_bits(change.key, change.field) != Some(change.after) {
                return Err(RehearsalError::Conflict);
            }
        }
        for change in self.applied.take().expect("validated receipt") {
            self.transforms
                .get_mut(&change.key)
                .expect("validated object")
                .set(change.field, f32::from_bits(change.before));
        }
        self.generation = 2;
        Ok(())
    }
}

pub fn rehearse_map_draft(
    scene: &Scene,
    expected: StateStamp,
) -> Result<RehearsalEvidence, RehearsalError> {
    let draft = FrozenMapDraft::capture(scene, expected)?;
    let mut sandbox = OfflineSandbox::from_scene(scene, expected)?;
    let receipt = sandbox.apply(&draft)?;
    let applied_readback = draft
        .changes
        .iter()
        .filter(|change| sandbox.sample_bits(change.key, change.field) == Some(change.after))
        .count();
    sandbox.revert(receipt)?;
    let restored_readback = draft
        .changes
        .iter()
        .filter(|change| sandbox.sample_bits(change.key, change.field) == Some(change.before))
        .count();
    if applied_readback != receipt.fields || restored_readback != receipt.fields {
        return Err(RehearsalError::Conflict);
    }
    Ok(RehearsalEvidence {
        fields: receipt.fields,
        applied_readback,
        restored_readback,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Axis, SceneObject, SourceLayer};

    #[test]
    fn sandbox_materializes_only_edited_objects_and_reads_untouched_originals() {
        let key = |offset| ObjectKey {
            family: Family::Part,
            offset,
        };
        let x = Field::Position(Axis::X);
        let mut scene = Scene::open(
            Source {
                mount: "test".into(),
                resource: "map".into(),
                revision: "v1".into(),
                outer_revision: None,
                layer: SourceLayer::Overlay,
            },
            (1..=8192)
                .map(|offset| SceneObject {
                    key: key(offset),
                    label: String::new(),
                    transform: Transform {
                        position: [-0.0, 1.0, 2.0],
                        rotation_degrees: None,
                        scale: None,
                    },
                })
                .collect(),
        )
        .unwrap();
        scene.set(scene.stamp(), key(1), x, 0.0).unwrap();
        scene
            .set(scene.stamp(), key(1), Field::Position(Axis::Y), 3.0)
            .unwrap();
        let draft = FrozenMapDraft::capture(&scene, scene.stamp()).unwrap();
        let mut sandbox = OfflineSandbox::from_scene(&scene, scene.stamp()).unwrap();
        assert_eq!(sandbox.transforms.len(), 0);
        assert_eq!(sandbox.sample_bits(key(1), x), Some((-0.0f32).to_bits()));
        let receipt = sandbox.apply(&draft).unwrap();
        assert_eq!(sandbox.transforms.len(), 1);
        assert_eq!(sandbox.sample_bits(key(1), x), Some(0.0f32.to_bits()));
        assert_eq!(sandbox.sample_bits(key(8192), x), Some((-0.0f32).to_bits()));
        sandbox.revert(receipt).unwrap();
        assert_eq!(sandbox.sample_bits(key(1), x), Some((-0.0f32).to_bits()));
        assert_eq!(
            scene.transform(key(1)).unwrap().get(x).unwrap().to_bits(),
            0.0f32.to_bits()
        );
    }
}
