//! A strictly in-process offline rehearsal receiver. It owns a disposable
//! copy of the already-open source. No OS process, transport or file API.
use crate::document::next_scene_id;
use crate::{Change, Family, Field, ObjectKey, Scene, Source, StateStamp, Transform};
use std::collections::{HashMap, HashSet};

const MAX_COOPERATIVE_FIELDS: usize = 4096;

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

pub struct OfflineSandbox {
    instance: u64,
    source: Source,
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

impl OfflineSandbox {
    pub fn from_scene(scene: &Scene, expected: StateStamp) -> Result<Self, RehearsalError> {
        scene
            .validate(expected)
            .map_err(|_| RehearsalError::Stale)?;
        Ok(Self {
            instance: next_scene_id().map_err(|_| RehearsalError::Capacity)?,
            source: scene.source().clone(),
            edit: expected,
            transforms: scene
                .objects()
                .map(|(source, _)| (source.key, source.transform))
                .collect(),
            generation: 0,
            applied: None,
            consumed: false,
        })
    }

    pub fn sample_bits(&self, object: ObjectKey, field: Field) -> Option<u32> {
        self.transforms.get(&object)?.get(field).map(f32::to_bits)
    }

    /// All comparisons finish before any field is applied. No auto-replay;
    /// a fresh rehearsal creates a fresh disposable sandbox.
    pub fn apply(&mut self, draft: &FrozenMapDraft) -> Result<SandboxReceipt, RehearsalError> {
        if self.consumed || draft.source != self.source || draft.edit != self.edit {
            return Err(RehearsalError::Stale);
        }
        if draft.changes.is_empty() {
            return Err(RehearsalError::Empty);
        }
        if draft.changes.len() > MAX_COOPERATIVE_FIELDS {
            return Err(RehearsalError::Capacity);
        }
        let mut unique = HashSet::with_capacity(draft.changes.len());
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
            if self.sample_bits(change.key, change.field) != Some(change.before) {
                return Err(RehearsalError::Conflict);
            }
        }
        for change in &draft.changes {
            self.transforms
                .get_mut(&change.key)
                .expect("validated object")
                .set(change.field, f32::from_bits(change.after));
        }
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
