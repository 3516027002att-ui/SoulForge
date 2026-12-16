//! The MSB part is the editable object. Replacing or dropping its geometry only
//! changes the projection: no placement, draft, selection or undo record moves.
use crate::{NativeMapSurfaceSource, invalid};
use napi::Result;
use napi_derive::napi;
use soulforge_scene::{DrawItem, DrawRole, Mesh, ObjectKey, Viewport};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

// Cap per-viewport metadata too: a model may consist of many tiny face sets.
const MAX_MODELS: usize = 128;
const MAX_SURFACE_DRAWS: usize = 4096;

#[napi(object)]
pub struct NativeMapResidency {
    pub models: u32,
    pub instances: u32,
    pub evicted_models: u32,
}

pub struct MapModel {
    pub parts: HashSet<ObjectKey>,
    pub chunks: Vec<(Arc<Mesh>, [u8; 3], NativeMapSurfaceSource)>,
}

impl MapModel {
    fn source(&self) -> &NativeMapSurfaceSource {
        // The adapter admits only complete, non-empty groups of one model.
        &self.chunks[0].2
    }

    fn for_part(&self, chunk: usize, part: ObjectKey) -> NativeMapSurfaceSource {
        let mut source = self.chunks[chunk].2.clone();
        source.part = part.into();
        source
    }

    /// Charge expanded work for the CPU renderer, not just unique mesh bytes.
    /// Each admitted part replaces one shared placement marker.
    pub fn retained(&self, old: Option<&MountedMap>, initial: &[DrawItem]) -> Result<usize> {
        let markers = old.map_or(initial, |map| &map.markers);
        let marker = &markers
            .first()
            .ok_or_else(|| invalid("MissingObject"))?
            .mesh;
        let mut vertices = markers.len() * marker.positions().len();
        let mut triangles = markers.len() * marker.triangle_count();
        let mut draws = 0;
        let mut fits = |model: &Self| {
            let n = model.parts.len();
            vertices -= n * marker.positions().len();
            triangles -= n * marker.triangle_count();
            draws += n * model.chunks.len();
            for (mesh, _, _) in &model.chunks {
                vertices += n * mesh.positions().len();
                triangles += n * mesh.triangle_count();
            }
            draws <= MAX_SURFACE_DRAWS && Viewport::fits_geometry(vertices, triangles)
        };
        if !fits(self) {
            return Err(invalid("Capacity"));
        }
        let Some(map) = old else { return Ok(0) };
        let source = self.source();
        for resident in &map.models {
            let existing = resident.source();
            if existing.model_offset == source.model_offset {
                continue;
            }
            if !resident.parts.is_disjoint(&self.parts)
                || (existing.resource == source.resource
                    && (existing.outer_revision != source.outer_revision
                        || (existing.binder_entry == source.binder_entry
                            && existing.revision != source.revision)))
            {
                return Err(invalid("InvalidMapSurface"));
            }
        }
        Ok(map
            .models
            .iter()
            .rev()
            .filter(|m| m.source().model_offset != source.model_offset)
            .take(MAX_MODELS - 1)
            .take_while(|m| fits(m))
            .count())
    }
}

pub struct MountedMap {
    markers: Vec<DrawItem>,
    models: VecDeque<MapModel>,
    // No resource strings per instance, and no new lookup by display name.
    by_draw: Vec<Option<(u16, u16)>>,
    evicted: u32,
}

impl MountedMap {
    pub fn new(markers: Vec<DrawItem>) -> Self {
        Self {
            markers,
            models: VecDeque::new(),
            by_draw: Vec::new(),
            evicted: 0,
        }
    }

    pub fn summary(&self) -> NativeMapResidency {
        NativeMapResidency {
            models: self.models.len() as u32,
            instances: self.models.iter().map(|m| m.parts.len() as u32).sum(),
            evicted_models: self.evicted,
        }
    }

    pub fn selected(&self, key: ObjectKey) -> Option<NativeMapSurfaceSource> {
        self.models
            .iter()
            .find(|m| m.parts.contains(&key))
            .map(|m| m.for_part(0, key))
    }

    pub fn hit(&self, draw: usize, key: ObjectKey) -> Option<NativeMapSurfaceSource> {
        let (model, chunk) = self.by_draw.get(draw).copied().flatten()?;
        Some(self.models[model as usize].for_part(chunk as usize, key))
    }

    /// Always rebuild in original part order so equal-depth ties stay stable.
    /// Reload is an atomic replacement, never two versions of a model at once.
    pub fn publish(&mut self, incoming: MapModel, retained: usize, draws: &mut Vec<DrawItem>) {
        self.models
            .retain(|m| m.source().model_offset != incoming.source().model_offset);
        let evict = self.models.len() - retained;
        self.evicted = self.evicted.saturating_add(evict as u32);
        self.models.drain(..evict);
        self.models.push_back(incoming);
        let mut instances = HashMap::new();
        for (index, model) in self.models.iter().enumerate() {
            instances.extend(model.parts.iter().map(|&part| (part, index)));
        }
        draws.clear();
        self.by_draw.clear();
        for marker in &self.markers {
            let key = marker.key;
            if let Some(&model) = instances.get(&key) {
                for (chunk, (mesh, color, _)) in self.models[model].chunks.iter().enumerate() {
                    draws.push(DrawItem {
                        key,
                        mesh: Arc::clone(mesh),
                        role: DrawRole::Surface,
                        color: *color,
                    });
                    self.by_draw.push(Some((model as u16, chunk as u16)));
                }
            } else {
                draws.push(DrawItem {
                    key,
                    mesh: Arc::clone(&marker.mesh),
                    role: marker.role,
                    color: marker.color,
                });
                self.by_draw.push(None);
            }
        }
    }
}
