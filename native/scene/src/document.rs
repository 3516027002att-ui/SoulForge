use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::{
    Axis, Change, Field, ObjectKey, SceneError, SceneObject, Source, StateStamp, Transform,
};

pub const MAX_OBJECTS: usize = 65_536;
const MAX_HISTORY: usize = 256;
const MAX_HISTORY_FIELDS: usize = 16_384;
static NEXT_SCENE: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_scene_id() -> Result<u64, SceneError> {
    let mut id = NEXT_SCENE.load(Ordering::Relaxed);
    loop {
        let next = id.checked_add(1).ok_or(SceneError::Capacity)?;
        match NEXT_SCENE.compare_exchange_weak(id, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return Ok(id),
            Err(current) => id = current,
        }
    }
}

struct ObjectState {
    source: SceneObject,
    transform: Transform,
}

struct Projection {
    objects: Vec<ObjectState>,
    by_key: HashMap<ObjectKey, usize>,
}

pub struct Scene {
    source: Source,
    stamp: StateStamp,
    projection: Projection,
    selected: Option<ObjectKey>,
    dirty: BTreeSet<ObjectKey>,
    undo: VecDeque<Vec<Change>>,
    redo: Vec<Vec<Change>>,
}

impl Projection {
    fn new(objects: Vec<SceneObject>) -> Result<Self, SceneError> {
        if objects.len() > MAX_OBJECTS {
            return Err(SceneError::Capacity);
        }
        let mut by_key = HashMap::with_capacity(objects.len());
        let mut projection = Vec::with_capacity(objects.len());
        for source in objects {
            if source.label.len() > 1024 || !source.transform.is_finite() {
                return Err(SceneError::InvalidObject);
            }
            if by_key.insert(source.key, projection.len()).is_some() {
                return Err(SceneError::DuplicateObject);
            }
            projection.push(ObjectState {
                transform: source.transform,
                source,
            });
        }
        Ok(Self {
            objects: projection,
            by_key,
        })
    }
}

impl Scene {
    pub fn open(source: Source, objects: Vec<SceneObject>) -> Result<Self, SceneError> {
        if !source.is_valid() {
            return Err(SceneError::InvalidSource);
        }
        let projection = Projection::new(objects)?;
        let scene = next_scene_id()?;
        Ok(Self {
            source,
            projection,
            stamp: StateStamp { scene, serial: 0 },
            selected: None,
            dirty: BTreeSet::new(),
            undo: VecDeque::new(),
            redo: Vec::new(),
        })
    }

    pub fn source(&self) -> &Source {
        &self.source
    }
    pub fn stamp(&self) -> StateStamp {
        self.stamp
    }
    pub fn selection(&self) -> Option<ObjectKey> {
        self.selected
    }

    pub fn objects(&self) -> impl ExactSizeIterator<Item = (&SceneObject, Transform)> {
        self.projection
            .objects
            .iter()
            .map(|item| (&item.source, item.transform))
    }

    pub fn transform(&self, key: ObjectKey) -> Option<Transform> {
        self.projection
            .objects
            .get(*self.projection.by_key.get(&key)?)
            .map(|item| item.transform)
    }

    pub(crate) fn original_transform(&self, key: ObjectKey) -> Option<Transform> {
        let item = self
            .projection
            .objects
            .get(*self.projection.by_key.get(&key)?)?;
        Some(item.source.transform)
    }

    pub fn object(&self, key: ObjectKey) -> Option<SceneObject> {
        let item = self
            .projection
            .objects
            .get(*self.projection.by_key.get(&key)?)?;
        let mut object = item.source.clone();
        object.transform = item.transform;
        Some(object)
    }

    pub fn select(
        &mut self,
        expected: StateStamp,
        key: Option<ObjectKey>,
    ) -> Result<(), SceneError> {
        self.validate(expected)?;
        if let Some(key) = key {
            self.index(key)?;
        }
        if self.selected != key {
            self.advance()?;
            self.selected = key;
        }
        Ok(())
    }

    pub fn set(
        &mut self,
        expected: StateStamp,
        key: ObjectKey,
        field: Field,
        value: f32,
    ) -> Result<bool, SceneError> {
        self.validate(expected)?;
        if !value.is_finite() {
            return Err(SceneError::InvalidNumber);
        }
        let index = self.index(key)?;
        let prior = self.projection.objects[index]
            .transform
            .get(field)
            .ok_or(SceneError::UnsupportedField)?;
        if prior.to_bits() == value.to_bits() {
            return Ok(false);
        }
        self.advance()?;
        self.apply(index, field, value);
        self.remember(vec![Change {
            key,
            field,
            before: prior.to_bits(),
            after: value.to_bits(),
        }]);
        self.redo.clear();
        Ok(true)
    }

    /// The sender's before bits must match the original projection. Local edits
    /// to unrelated fields survive, and equal edits do not enter history twice.
    pub fn apply_map_draft(
        &mut self,
        draft: &crate::FrozenMapDraft,
    ) -> Result<usize, crate::RehearsalError> {
        use crate::RehearsalError;
        let current = self.review_map_draft(draft)?;
        let mut group = Vec::new();
        for (&change, bits) in draft.changes.iter().zip(current) {
            if bits == change.after {
                continue;
            }
            if bits != change.before {
                return Err(RehearsalError::Conflict);
            }
            group.push(change);
        }
        if group.is_empty() {
            return Ok(0);
        }
        // Keep the merged draft exportable and within the rehearsal budget.
        let count = group.len();
        if self.draft_changes().len() + count > crate::MAX_COOPERATIVE_FIELDS {
            return Err(RehearsalError::Capacity);
        }
        self.advance().map_err(|_| RehearsalError::Capacity)?;
        self.apply_group(&group, false);
        self.remember(group);
        self.redo.clear();
        Ok(count)
    }

    pub fn undo(&mut self, expected: StateStamp) -> Result<bool, SceneError> {
        self.validate(expected)?;
        if self.undo.is_empty() {
            return Ok(false);
        }
        self.advance()?;
        let group = self.undo.pop_back().expect("non-empty history");
        self.apply_group(&group, true);
        self.redo.push(group);
        Ok(true)
    }

    pub fn redo(&mut self, expected: StateStamp) -> Result<bool, SceneError> {
        self.validate(expected)?;
        if self.redo.is_empty() {
            return Ok(false);
        }
        self.advance()?;
        let group = self.redo.pop().expect("non-empty redo");
        self.apply_group(&group, false);
        self.remember(group);
        Ok(true)
    }

    // Every group is prevalidated against this projection and contains only
    // distinct fields. Replacing the projection always clears both stacks.
    fn apply_group(&mut self, group: &[Change], reverse: bool) {
        for change in group {
            let index = self.projection.by_key[&change.key];
            let bits = if reverse { change.before } else { change.after };
            self.apply(index, change.field, f32::from_bits(bits));
        }
    }

    /// Publish a new render projection of the same immutable source, invalidating old picks.
    pub fn revise_projection(&mut self, expected: StateStamp) -> Result<(), SceneError> {
        self.validate(expected)?;
        self.advance()
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn is_dirty(&self) -> bool {
        !self.dirty.is_empty()
    }

    pub fn draft_changes(&self) -> Vec<Change> {
        let mut result = Vec::new();
        for &key in &self.dirty {
            let state = &self.projection.objects[self.projection.by_key[&key]];
            for field in Field::ALL {
                if let (Some(before), Some(after)) = (
                    state.source.transform.get(field),
                    state.transform.get(field),
                ) {
                    if before.to_bits() != after.to_bits() {
                        result.push(Change {
                            key,
                            field,
                            before: before.to_bits(),
                            after: after.to_bits(),
                        });
                    }
                }
            }
        }
        result
    }

    /// Switch projection in-place only for the same physical source. Camera/layout
    /// live above this state; the old offset is not assumed to locate a survivor.
    pub fn replace_source(
        &mut self,
        expected: StateStamp,
        source: Source,
        objects: Vec<SceneObject>,
    ) -> Result<(), SceneError> {
        self.validate(expected)?;
        if !self.dirty.is_empty() {
            return Err(SceneError::DraftPending);
        }
        if !source.is_valid()
            || source.mount != self.source.mount
            || source.resource != self.source.resource
            || source.layer != self.source.layer
            || source == self.source
        {
            return Err(SceneError::InvalidSource);
        }
        let projection = Projection::new(objects)?;
        self.advance()?;
        self.source = source;
        self.projection = projection;
        self.selected = None;
        self.undo.clear();
        self.redo.clear();
        Ok(())
    }

    pub(crate) fn validate(&self, expected: StateStamp) -> Result<(), SceneError> {
        if expected != self.stamp {
            return Err(SceneError::StaleState);
        }
        Ok(())
    }
    fn advance(&mut self) -> Result<(), SceneError> {
        self.stamp.serial = self
            .stamp
            .serial
            .checked_add(1)
            .ok_or(SceneError::Capacity)?;
        Ok(())
    }
    fn index(&self, key: ObjectKey) -> Result<usize, SceneError> {
        self.projection
            .by_key
            .get(&key)
            .copied()
            .ok_or(SceneError::MissingObject)
    }
    fn remember(&mut self, group: Vec<Change>) {
        let mut fields = self.undo.iter().map(Vec::len).sum::<usize>() + group.len();
        while self.undo.len() >= MAX_HISTORY || fields > MAX_HISTORY_FIELDS {
            let Some(old) = self.undo.pop_front() else {
                break;
            };
            fields -= old.len();
        }
        self.undo.push_back(group);
    }
    fn apply(&mut self, index: usize, field: Field, value: f32) {
        let item = &mut self.projection.objects[index];
        item.transform.set(field, value);
        let key = item.source.key;
        if Field::ALL.into_iter().all(|field| {
            item.source.transform.get(field).map(f32::to_bits)
                == item.transform.get(field).map(f32::to_bits)
        }) {
            self.dirty.remove(&key);
        } else {
            self.dirty.insert(key);
        }
    }
}

impl Source {
    pub(crate) fn is_valid(&self) -> bool {
        fn is_field(s: &str) -> bool {
            !s.is_empty() && s.len() <= 1024 && !s.chars().any(char::is_control)
        }
        is_field(&self.mount)
            && is_field(&self.resource)
            && is_field(&self.revision)
            && self.outer_revision.as_deref().is_none_or(is_field)
    }
}

impl Axis {
    pub(crate) const fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }
}

impl Field {
    const ALL: [Self; 9] = [
        Self::Position(Axis::X),
        Self::Position(Axis::Y),
        Self::Position(Axis::Z),
        Self::Rotation(Axis::X),
        Self::Rotation(Axis::Y),
        Self::Rotation(Axis::Z),
        Self::Scale(Axis::X),
        Self::Scale(Axis::Y),
        Self::Scale(Axis::Z),
    ];
}

impl Transform {
    fn is_finite(self) -> bool {
        self.position.into_iter().all(f32::is_finite)
            && self
                .rotation_degrees
                .is_none_or(|value| value.into_iter().all(f32::is_finite))
            && self
                .scale
                .is_none_or(|value| value.into_iter().all(f32::is_finite))
    }

    pub fn get(self, field: Field) -> Option<f32> {
        match field {
            Field::Position(axis) => Some(self.position[axis.index()]),
            Field::Rotation(axis) => self.rotation_degrees.map(|value| value[axis.index()]),
            Field::Scale(axis) => self.scale.map(|value| value[axis.index()]),
        }
    }

    // Only execute after checking that the field exists in immutable source data.
    pub(crate) fn set(&mut self, field: Field, value: f32) {
        match field {
            Field::Position(axis) => self.position[axis.index()] = value,
            Field::Rotation(axis) => {
                if let Some(rotation) = &mut self.rotation_degrees {
                    rotation[axis.index()] = value;
                }
            }
            Field::Scale(axis) => {
                if let Some(scale) = &mut self.scale {
                    scale[axis.index()] = value;
                }
            }
        }
    }
}
