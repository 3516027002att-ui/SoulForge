//! Electron/Node binds directly to one Rust scene per document instance.
//! The host supplies only known format projections. This module has no game
//! decoder, path access, process integration, or file mutation capability.

mod map_draft;
mod map_residency;
mod motion_projection;
mod skin_draft;
mod skin_preview;
mod texture_projection;
mod wire;

use map_draft::{NativeChange, NativeMapDraft};
use map_residency::{MapModel, MountedMap, NativeMapResidency};
use motion_projection::{NativeMotionProject, NativeSkinMotion};
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use skin_draft::{NativeSkinDraft, NativeWeightChange, NativeWeightReview};
use skin_preview::{NativeExportRig, NativeFlverSkin, PreviewVertex, SkinBounds, SkinPreview};
use soulforge_scene::{
    DrawItem, DrawRole, DrawTexturePreview, HitElement, Mesh, ObjectKey, Scene, SceneObject,
    StateStamp, TextureDraft, Triangle, Viewport, WeightOperation, WrapMode,
};
use std::sync::Arc;
use wire::*;

#[napi(object)]
pub struct NativeState {
    pub picked_surface: Option<NativeSurfaceHit>,
    pub map_surface: Option<NativeMapSurfaceSource>,
    pub map_residency: Option<NativeMapResidency>,
    pub material_source: Option<NativeMaterialSource>,
    pub uv_sets: u32,
    pub material_preview: Option<NativeMaterialPreview>,
    pub skin_available: bool,
    pub skin_motion: Option<NativeSkinMotion>,
    pub skin_bounds: Option<NativeBounds>,
    pub stamp: NativeStamp,
    pub selected: Option<NativeObject>,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}
#[napi(object)]
pub struct NativeBounds {
    pub min: Vec<f64>,
    pub max: Vec<f64>,
}
#[napi(object)]
pub struct NativeImage {
    pub stamp: NativeFrameStamp,
    pub rgba: Buffer,
}
#[napi(object)]
pub struct NativeRehearsal {
    pub fields: u32,
    pub applied_readback: u32,
    pub restored_readback: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeSurfaceHit {
    pub face_set: u32,
    pub primitive_start: u32,
    pub frame_draw: u32,
    pub vertices: Vec<u32>,
    pub map_identity: Option<NativeMapSurfaceSource>,
}

#[napi(object)]
pub struct NativeSurface {
    pub key: NativeKey,
    pub face_set: u32,
    pub index_bytes: u32,
    pub positions: Buffer,
    pub indices: Buffer,
    pub source_primitives: Buffer,
    pub color: Vec<u32>,
    pub skin: Option<NativeFlverSkin>,
    pub uv_sets: Option<Vec<Buffer>>,
    pub material_source: Option<NativeMaterialSource>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeMaterialSlot {
    pub slot: u32,
    pub role: String,
    pub name: String,
}
#[napi(object)]
#[derive(Clone)]
pub struct NativeMaterialSource {
    pub slot: u32,
    pub name: String,
    pub shader: String,
    pub textures: Vec<NativeMaterialSlot>,
}
#[napi(object)]
#[derive(Clone)]
pub struct NativeMaterialPreview {
    pub uv: u32,
    pub mip: u32,
    pub wrap: String,
}
#[napi(object)]
pub struct NativeMaterialInput {
    pub dds: Buffer,
    pub uv: u32,
    pub mip: u32,
    pub wrap: String,
}

struct MeshMaterial {
    source: NativeMaterialSource,
    uv: Vec<Arc<[[f32; 2]]>>,
    active: Option<(DrawTexturePreview, NativeMaterialPreview)>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeMapSurfaceSource {
    pub part: NativeKey,
    pub model_offset: String,
    pub resource: String,
    pub revision: String,
    pub outer_revision: Option<String>,
    pub binder_entry: Option<u32>,
    pub mesh: u32,
    pub material_slot: i32,
    pub face_set: u32,
}

#[napi(object)]
pub struct NativeMapChunk {
    pub surface: NativeSurface,
    pub source: NativeMapSurfaceSource,
}
#[napi]
pub struct NativeScene {
    scene: Scene,
    viewport: Viewport,
    draws: Vec<DrawItem>,
    surface_ordinals: Option<Vec<u32>>,
    surface_bounds: Option<([f64; 3], [f64; 3])>,
    picked_surface: Option<NativeSurfaceHit>,
    skin: Option<SkinPreview>,
    map_surface: Option<MountedMap>,
    material: Option<MeshMaterial>,
}

#[napi]
impl NativeScene {
    #[napi(constructor)]
    pub fn open(
        source: NativeSource,
        objects: Vec<NativeObject>,
        surfaces: Option<Vec<NativeSurface>>,
    ) -> Result<Self> {
        if objects.len() > soulforge_scene::MAX_OBJECTS {
            return Err(invalid("Capacity"));
        }
        let objects = objects
            .into_iter()
            .map(SceneObject::try_from)
            .collect::<Result<Vec<_>>>()?;
        let scene = Scene::open(source.try_into()?, objects).map_err(rejected)?;
        if let Some(surfaces) = surfaces {
            if surfaces.len() > 32 {
                return Err(invalid("Capacity"));
            }
            let mut draws = Vec::with_capacity(surfaces.len());
            let mut ordinals = Vec::with_capacity(surfaces.len());
            let mut skin = None;
            let mut material = None;
            let mut bounds: Option<([f64; 3], [f64; 3])> = None;
            let skin_allowed = surfaces.len() == 1;
            for (draw, surface) in surfaces.into_iter().enumerate() {
                let key = ObjectKey::try_from(surface.key)?;
                if scene.transform(key).is_none() {
                    return Err(invalid("MissingObject"));
                }
                let mesh = Arc::new(decode_surface(
                    surface.positions,
                    surface.indices,
                    surface.source_primitives,
                    surface.index_bytes,
                )?);
                let (min, max) = mesh.bounds();
                if skin_allowed {
                    skin = surface.skin.and_then(|input| {
                        SkinPreview::new(
                            draw,
                            scene.source().revision.clone(),
                            Arc::clone(&mesh),
                            (min, max),
                            input,
                        )
                        .ok()
                    });
                    if let Some(source) = surface.material_source {
                        let uv = surface
                            .uv_sets
                            .and_then(|sets| {
                                if sets.is_empty() || sets.len() > 4 {
                                    return None;
                                }
                                sets.into_iter()
                                    .map(|data| decode_scene_uv(&data, mesh.positions().len()))
                                    .collect::<Option<Vec<_>>>()
                            })
                            .unwrap_or_default();
                        material = Some(MeshMaterial {
                            source,
                            uv,
                            active: None,
                        });
                    }
                }
                let color =
                    <[u32; 3]>::try_from(surface.color).map_err(|_| invalid("InvalidColor"))?;
                if color.into_iter().any(|v| v > 255) {
                    return Err(invalid("InvalidColor"));
                }
                bounds = Some(match bounds {
                    None => (min, max),
                    Some((first, last)) => (
                        std::array::from_fn(|i| first[i].min(min[i])),
                        std::array::from_fn(|i| last[i].max(max[i])),
                    ),
                });
                ordinals.push(surface.face_set);
                draws.push(DrawItem {
                    key,
                    mesh,
                    role: DrawRole::Surface,
                    color: color.map(|v| v as u8),
                });
            }
            return Ok(Self {
                scene,
                viewport: Viewport::default(),
                draws,
                surface_ordinals: Some(ordinals),
                surface_bounds: bounds,
                picked_surface: None,
                skin,
                map_surface: None,
                material,
            });
        }
        let mesh = Arc::new(marker_mesh(marker_size(&scene))?);
        let markers = scene
            .objects()
            .map(|(object, _)| DrawItem {
                key: object.key,
                mesh: Arc::clone(&mesh),
                role: DrawRole::PlacementMarker,
                color: match object.key.family {
                    soulforge_scene::Family::Part => [102, 169, 219],
                    soulforge_scene::Family::Region => [138, 205, 151],
                    soulforge_scene::Family::Model => [200, 166, 111],
                },
            })
            .collect();
        Ok(Self {
            scene,
            viewport: Viewport::default(),
            draws: markers,
            surface_ordinals: None,
            surface_bounds: None,
            picked_surface: None,
            skin: None,
            map_surface: None,
            material: None,
        })
    }

    #[napi]
    pub fn reset_view(&mut self) {
        self.viewport = Viewport::default();
    }

    #[napi]
    pub fn state(&self) -> NativeState {
        NativeState {
            picked_surface: self.picked_surface.clone(),
            map_surface: self.scene.selection().and_then(|key| {
                self.picked_surface
                    .as_ref()
                    .and_then(|hit| hit.map_identity.clone())
                    .or_else(|| self.map_surface.as_ref()?.selected(key))
            }),
            map_residency: self.map_surface.as_ref().map(MountedMap::summary),
            material_source: self
                .material
                .as_ref()
                .map(|material| material.source.clone()),
            uv_sets: self
                .material
                .as_ref()
                .map_or(0, |material| material.uv.len() as u32),
            material_preview: self.material.as_ref().and_then(|material| {
                material
                    .active
                    .as_ref()
                    .map(|(_, description)| description.clone())
            }),
            skin_available: self.skin.is_some(),
            skin_motion: self.skin.as_ref().and_then(SkinPreview::motion_info),
            skin_bounds: self.skin.as_ref().and_then(|_| self.bounds()),
            stamp: self.scene.stamp().into(),
            selected: self
                .scene
                .selection()
                .and_then(|key| self.scene.object(key))
                .map(Into::into),
            dirty: self.scene.is_dirty() || self.skin.as_ref().is_some_and(SkinPreview::is_dirty),
            can_undo: self
                .skin
                .as_ref()
                .map_or_else(|| self.scene.can_undo(), SkinPreview::can_undo),
            can_redo: self
                .skin
                .as_ref()
                .map_or_else(|| self.scene.can_redo(), SkinPreview::can_redo),
        }
    }

    #[napi]
    pub fn list(&self, first: u32, size: u32) -> Result<Vec<NativeObject>> {
        if size == 0 || size > 256 {
            return Err(invalid("InvalidPage"));
        }
        Ok(self
            .scene
            .objects()
            .skip(first as usize)
            .take(size as usize)
            .map(|(source, transform)| {
                NativeObject::from(SceneObject {
                    key: source.key,
                    label: source.label.clone(),
                    transform,
                })
            })
            .collect())
    }

    #[napi]
    pub fn bounds(&self) -> Option<NativeBounds> {
        let bounds = if self.surface_ordinals.is_some() {
            self.surface_bounds
        } else {
            position_bounds(&self.scene)
        };
        bounds.map(|(min, max)| NativeBounds {
            min: min.into(),
            max: max.into(),
        })
    }

    #[napi]
    pub fn select(&mut self, stamp: NativeStamp, key: Option<NativeKey>) -> Result<NativeState> {
        self.scene
            .select(stamp.try_into()?, key.map(TryInto::try_into).transpose()?)
            .map_err(rejected)?;
        self.picked_surface = None;
        Ok(self.state())
    }

    #[napi]
    pub fn set(
        &mut self,
        stamp: NativeStamp,
        key: NativeKey,
        field: String,
        value: f64,
    ) -> Result<NativeState> {
        if self.surface_ordinals.is_some() {
            return Err(invalid("UnsupportedField"));
        }
        self.scene
            .set(
                stamp.try_into()?,
                key.try_into()?,
                decode_field(&field)?,
                exact_f32(value)?,
            )
            .map_err(rejected)?;
        Ok(self.state())
    }

    #[napi]
    pub fn undo(&mut self, stamp: NativeStamp) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        if self.skin.is_some() {
            return self.edit_skin(stamp, WeightOperation::Undo);
        }
        self.scene.undo(stamp).map_err(rejected)?;
        Ok(self.state())
    }

    #[napi]
    pub fn redo(&mut self, stamp: NativeStamp) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        if self.skin.is_some() {
            return self.edit_skin(stamp, WeightOperation::Redo);
        }
        self.scene.redo(stamp).map_err(rejected)?;
        Ok(self.state())
    }

    #[napi]
    pub fn draft(&self) -> Vec<NativeChange> {
        self.scene
            .draft_changes()
            .into_iter()
            .map(Into::into)
            .collect()
    }

    #[napi]
    pub fn skin_vertex(&self, stamp: NativeStamp, slot: f64) -> Result<PreviewVertex> {
        self.assert_current(stamp.try_into()?)?;
        self.skin_view()?.vertex(exact_u32(slot)?)
    }

    #[napi]
    pub fn skin_rig(&self, stamp: NativeStamp) -> Result<NativeExportRig> {
        self.assert_current(stamp.try_into()?)?;
        self.skin_view()?.reference_rig()
    }

    #[napi]
    pub fn skin_transfer(
        &mut self,
        stamp: NativeStamp,
        slot: f64,
        donor: f64,
        receiver: f64,
        units: f64,
        locked: Vec<f64>,
    ) -> Result<NativeState> {
        self.edit_skin(
            stamp.try_into()?,
            WeightOperation::Transfer {
                slots: &[exact_u32(slot)?],
                donor: exact_u8(donor)?,
                receiver: exact_u8(receiver)?,
                units: exact_u8(units)?,
                locked: &locked_bones(locked)?,
            },
        )
    }

    #[napi]
    pub fn export_skin_glb(&self, stamp: NativeStamp) -> Result<Buffer> {
        self.assert_current(stamp.try_into()?)?;
        let (mesh, face_set) = skin_draft::surface(self)?;
        let uv_sets = self
            .material
            .as_ref()
            .map_or(&[][..], |material| material.uv.as_slice());
        self.skin_view()?.export_glb(mesh, face_set, uv_sets)
    }

    #[napi]
    pub fn export_skin_draft(&self, stamp: NativeStamp) -> Result<NativeSkinDraft> {
        self.assert_current(stamp.try_into()?)?;
        NativeSkinDraft::capture(self)
    }

    #[napi]
    pub fn review_skin_draft(
        &self,
        stamp: NativeStamp,
        input: NativeSkinDraft,
        locked: Vec<f64>,
    ) -> Result<Vec<NativeWeightReview>> {
        self.assert_current(stamp.try_into()?)?;
        let changes = input.bind(self)?;
        let review = self.skin_view()?.review(&changes, &locked_bones(locked)?)?;
        Ok(review.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn apply_skin_draft(
        &mut self,
        stamp: NativeStamp,
        input: NativeSkinDraft,
        locked: Vec<f64>,
    ) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        self.assert_current(stamp)?;
        let changes = input.bind(self)?;
        self.edit_skin(
            stamp,
            WeightOperation::Merge {
                changes: &changes,
                locked: &locked_bones(locked)?,
            },
        )
    }

    #[napi]
    pub fn skin_pose(
        &mut self,
        stamp: NativeStamp,
        bone: f64,
        degrees: f64,
    ) -> Result<NativeState> {
        self.project_skin(stamp.try_into()?, |skin, mesh| {
            skin.try_pose(mesh, exact_u32(bone)?, degrees).map(Some)
        })
    }

    #[napi]
    pub fn skin_motion_open(
        &mut self,
        stamp: NativeStamp,
        project: NativeMotionProject,
    ) -> Result<NativeState> {
        self.project_skin(stamp.try_into()?, |skin, mesh| {
            skin.open_motion(mesh, project).map(Some)
        })
    }

    #[napi]
    pub fn skin_motion_seek(
        &mut self,
        stamp: NativeStamp,
        time: f64,
        place_root: bool,
    ) -> Result<NativeState> {
        self.project_skin(stamp.try_into()?, |skin, mesh| {
            skin.seek_motion(mesh, time, place_root).map(Some)
        })
    }

    #[napi]
    pub fn skin_motion_close(&mut self, stamp: NativeStamp) -> Result<NativeState> {
        self.project_skin(stamp.try_into()?, |skin, mesh| {
            Ok(Some(skin.restore_bind(mesh)))
        })
    }

    #[napi]
    pub fn skin_draft(&self) -> Vec<NativeWeightChange> {
        self.skin
            .as_ref()
            .map(SkinPreview::changes)
            .unwrap_or_default()
    }

    #[napi]
    pub fn export_map_draft(&self, stamp: NativeStamp) -> Result<NativeMapDraft> {
        if self.surface_ordinals.is_some() {
            return Err(invalid("UnsupportedField"));
        }
        let draft = soulforge_scene::FrozenMapDraft::capture(&self.scene, stamp.try_into()?)
            .map_err(rejected)?;
        Ok(draft.into())
    }

    #[napi]
    pub fn review_map_draft(&self, stamp: NativeStamp, input: NativeMapDraft) -> Result<Vec<u32>> {
        let draft = input.bind(self, stamp)?;
        self.scene.review_map_draft(&draft).map_err(rejected)
    }

    #[napi]
    pub fn apply_map_draft(
        &mut self,
        stamp: NativeStamp,
        input: NativeMapDraft,
    ) -> Result<NativeState> {
        let draft = input.bind(self, stamp)?;
        if self.scene.apply_map_draft(&draft).map_err(rejected)? > 0 {
            self.picked_surface = None;
        }
        Ok(self.state())
    }

    /// Uses a disposable app-owned receiver. No link to a game executable.
    #[napi]
    pub fn rehearse_map(&self, stamp: NativeStamp) -> Result<NativeRehearsal> {
        if self.surface_ordinals.is_some() {
            return Err(invalid("UnsupportedField"));
        }
        let checked = soulforge_scene::rehearse_map_draft(&self.scene, stamp.try_into()?)
            .map_err(rejected)?;
        Ok(NativeRehearsal {
            fields: checked.fields as u32,
            applied_readback: checked.applied_readback as u32,
            restored_readback: checked.restored_readback as u32,
        })
    }

    /// The host already established the exact MSB model reference and geometry
    /// custody. Only the currently selected, fully placed part may install it.
    #[napi]
    pub fn install_map_surface(
        &mut self,
        stamp: NativeStamp,
        input: NativeSurface,
        source: NativeMapSurfaceSource,
    ) -> Result<NativeState> {
        self.install_map_model(
            stamp,
            vec![NativeMapChunk {
                surface: input,
                source,
            }],
            vec![],
        )
    }

    #[napi]
    pub fn install_map_model(
        &mut self,
        stamp: NativeStamp,
        chunks: Vec<NativeMapChunk>,
        peers: Vec<NativeKey>,
    ) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        self.assert_current(stamp)?;
        if chunks.is_empty() || chunks.len() > 128 || peers.len() > 23 {
            return Err(invalid("Capacity"));
        }
        let original = chunks[0].source.clone();
        let key = ObjectKey::try_from(original.part.clone())?;
        if self.surface_ordinals.is_some()
            || key.family != soulforge_scene::Family::Part
            || self.scene.selection() != Some(key)
            || number_id(&original.model_offset)? == 0
            || original.resource.is_empty()
            || original.resource.len() > 1024
            || original.revision.len() != 64
            || !original.revision.bytes().all(|v| v.is_ascii_hexdigit())
            || original
                .outer_revision
                .as_ref()
                .is_some_and(|rev| rev.len() != 64 || !rev.bytes().all(|v| v.is_ascii_hexdigit()))
            || original.binder_entry.is_some() != original.outer_revision.is_some()
        {
            return Err(invalid("InvalidMapSurface"));
        }
        let mut keys = std::collections::HashSet::from([key]);
        for peer in peers {
            let part = ObjectKey::try_from(peer)?;
            if part.family != soulforge_scene::Family::Part || !keys.insert(part) {
                return Err(invalid("InvalidMapSurface"));
            }
        }
        for &part in &keys {
            let placed = self
                .scene
                .transform(part)
                .ok_or_else(|| invalid("MissingObject"))?;
            if placed.rotation_degrees.is_none() || placed.scale.is_none() {
                return Err(invalid("UnsupportedField"));
            }
        }
        let mut seen = std::collections::HashSet::new();
        let mut geometry = Vec::with_capacity(chunks.len());
        let (mut vertices, mut triangles) = (0, 0);
        for NativeMapChunk {
            surface: item,
            source,
        } in chunks
        {
            if ObjectKey::try_from(item.key)? != key
                || ObjectKey::try_from(source.part.clone())? != key
                || source.model_offset != original.model_offset
                || source.resource != original.resource
                || source.revision != original.revision
                || source.outer_revision != original.outer_revision
                || source.binder_entry != original.binder_entry
                || source.face_set != item.face_set
                || item.skin.is_some()
                || item.uv_sets.is_some()
                || item.material_source.is_some()
                || !seen.insert((source.mesh, source.face_set))
            {
                return Err(invalid("InvalidMapSurface"));
            }
            let mesh = Arc::new(decode_surface(
                item.positions,
                item.indices,
                item.source_primitives,
                item.index_bytes,
            )?);
            vertices += mesh.positions().len() * keys.len();
            triangles += mesh.triangle_count() * keys.len();
            if !Viewport::fits_geometry(vertices, triangles) {
                return Err(invalid("Capacity"));
            }
            let color = <[u32; 3]>::try_from(item.color).map_err(|_| invalid("InvalidColor"))?;
            if color.iter().any(|v| *v > 255) {
                return Err(invalid("InvalidColor"));
            }
            geometry.push((mesh, color.map(|v| v as u8), source));
        }
        let model = MapModel {
            parts: keys,
            chunks: geometry,
        };
        let retained = model.retained(self.map_surface.as_ref(), &self.draws)?;
        self.scene.revise_projection(stamp).map_err(rejected)?;
        let mounted = self
            .map_surface
            .get_or_insert_with(|| MountedMap::new(std::mem::take(&mut self.draws)));
        mounted.publish(model, retained, &mut self.draws);
        self.picked_surface = None;
        Ok(self.state())
    }

    #[napi]
    pub fn preview_material(
        &mut self,
        stamp: NativeStamp,
        overlay: Option<NativeMaterialInput>,
    ) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        self.assert_current(stamp)?;
        let material = self
            .material
            .as_mut()
            .ok_or_else(|| invalid("UnsupportedField"))?;
        let next = match overlay {
            Some(payload) => {
                let uv = material
                    .uv
                    .get(payload.uv as usize)
                    .ok_or_else(|| invalid("UnsupportedField"))?;
                let wrap = match payload.wrap.as_str() {
                    "clamp" => WrapMode::Clamp,
                    "repeat" => WrapMode::Repeat,
                    _ => return Err(invalid("InvalidMaterialPreview")),
                };
                if payload.dds.len() > 8 * 1024 * 1024 {
                    return Err(invalid("Capacity"));
                }
                let texture =
                    TextureDraft::open_standalone(payload.dds.to_vec()).map_err(rejected)?;
                let image = texture.preview(payload.mip as usize).map_err(rejected)?;
                let layer = DrawTexturePreview::new(
                    0,
                    image.width,
                    image.height,
                    image.pixels,
                    Arc::clone(uv),
                    wrap,
                )
                .map_err(|_| invalid("InvalidMaterialPreview"))?;
                Some((
                    layer,
                    NativeMaterialPreview {
                        uv: payload.uv,
                        mip: payload.mip,
                        wrap: payload.wrap,
                    },
                ))
            }
            None if material.active.is_none() => return Ok(self.state()),
            None => None,
        };
        self.scene.revise_projection(stamp).map_err(rejected)?;
        material.active = next;
        self.picked_surface = None;
        Ok(self.state())
    }

    #[napi]
    pub fn frame(&mut self, layout: NativeLayout, camera: NativeCamera) -> Result<NativeImage> {
        let output = self
            .viewport
            .render_with_texture(
                &self.scene,
                layout.try_into()?,
                camera.try_into()?,
                &self.draws,
                self.material
                    .as_ref()
                    .and_then(|material| material.active.as_ref().map(|(preview, _)| preview)),
            )
            .map_err(rejected)?;
        Ok(NativeImage {
            stamp: output.stamp.into(),
            rgba: output.rgba.into(),
        })
    }

    #[napi]
    pub fn present(&mut self, stamp: NativeFrameStamp) -> Result<()> {
        self.viewport
            .present(&self.scene, stamp.try_into()?)
            .map_err(rejected)
    }

    #[napi]
    pub fn pick(
        &mut self,
        stamp: NativeFrameStamp,
        sequence: String,
        x: u32,
        y: u32,
    ) -> Result<NativeState> {
        let stamp = stamp.try_into()?;
        let hit = self
            .viewport
            .hit(&self.scene, stamp, number_id(&sequence)?, x, y)
            .map_err(rejected)?;
        self.scene
            .select(stamp.scene, hit.map(|hit| hit.key))
            .map_err(rejected)?;
        self.picked_surface = hit.and_then(|hit| {
            let HitElement::Surface(primitive_start) = hit.element else {
                return None;
            };
            let map_identity = self
                .map_surface
                .as_ref()
                .and_then(|m| m.hit(hit.draw as usize, hit.key));
            let face_set = self
                .surface_ordinals
                .as_ref()
                .and_then(|items| items.get(hit.draw as usize))
                .copied()
                .or_else(|| map_identity.as_ref().map(|source| source.face_set))?;
            let vertices = self
                .draws
                .get(hit.draw as usize)?
                .mesh
                .source_vertices(primitive_start)?;
            Some(NativeSurfaceHit {
                primitive_start,
                face_set,
                frame_draw: hit.draw,
                vertices: vertices.into(),
                map_identity,
            })
        });
        Ok(self.state())
    }
}

fn locked_bones(values: Vec<f64>) -> Result<Vec<u32>> {
    if values.len() > 512 {
        return Err(invalid("Capacity"));
    }
    let mut seen = [false; 512];
    values
        .into_iter()
        .map(|value| {
            let slot = exact_u32(value)?;
            let visited = seen
                .get_mut(slot as usize)
                .ok_or_else(|| invalid("InvalidBoneSlot"))?;
            if *visited {
                return Err(invalid("DuplicateBone"));
            }
            *visited = true;
            Ok(slot)
        })
        .collect()
}

impl NativeScene {
    fn skin_view(&self) -> Result<&SkinPreview> {
        self.skin
            .as_ref()
            .ok_or_else(|| invalid("UnsupportedField"))
    }

    fn edit_skin(
        &mut self,
        stamp: StateStamp,
        operation: WeightOperation<'_>,
    ) -> Result<NativeState> {
        self.project_skin(stamp, |skin, mesh| skin.edit(mesh, operation))
    }

    fn project_skin(
        &mut self,
        stamp: StateStamp,
        project: impl FnOnce(&mut SkinPreview, &mut Arc<Mesh>) -> Result<Option<SkinBounds>>,
    ) -> Result<NativeState> {
        self.assert_current(stamp)?;
        let skin = self
            .skin
            .as_mut()
            .ok_or_else(|| invalid("UnsupportedField"))?;
        if let Some(bounds) = project(skin, &mut self.draws[skin.draw].mesh)? {
            self.surface_bounds = Some(bounds);
            self.scene.revise_projection(stamp).map_err(rejected)?;
        }
        Ok(self.state())
    }

    fn assert_current(&self, stamp: soulforge_scene::StateStamp) -> Result<()> {
        if stamp != self.scene.stamp() || stamp.serial == u64::MAX {
            return Err(invalid("StaleState"));
        }
        Ok(())
    }
}

fn decode_scene_uv(bytes: &[u8], vertices: usize) -> Option<Arc<[[f32; 2]]>> {
    if bytes.len() != vertices.checked_mul(8)? {
        return None;
    }
    bytes
        .chunks_exact(8)
        .map(|part| {
            let a = f32::from_le_bytes(part[..4].try_into().ok()?);
            let b = f32::from_le_bytes(part[4..].try_into().ok()?);
            (a.is_finite() && b.is_finite()).then_some([a, b])
        })
        .collect::<Option<Vec<_>>>()
        .map(Arc::from)
}

fn decode_surface(
    positions: Buffer,
    indices: Buffer,
    source: Buffer,
    index_bytes: u32,
) -> Result<Mesh> {
    let width = match index_bytes {
        2 => 2,
        4 => 4,
        _ => return Err(invalid("InvalidGeometry")),
    };
    if positions.is_empty()
        || positions.len() % 12 != 0
        || positions.len() > 100_000 * 12
        || indices.is_empty()
        || indices.len() % (width * 3) != 0
        || indices.len() > 300_000 * width
        || source.len() != indices.len() / (width * 3) * 4
    {
        return Err(invalid("InvalidGeometry"));
    }
    let coordinate =
        |row: &[u8], i: usize| f32::from_le_bytes([row[i], row[i + 1], row[i + 2], row[i + 3]]);
    let positions = positions
        .chunks_exact(12)
        .map(|row| [coordinate(row, 0), coordinate(row, 4), coordinate(row, 8)])
        .collect();
    let triangles = indices
        .chunks_exact(width * 3)
        .zip(source.chunks_exact(4))
        .map(|(bytes, source)| {
            let indices = std::array::from_fn(|i| {
                let at = i * width;
                if width == 2 {
                    u32::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
                } else {
                    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
                }
            });
            let source_primitive = u32::from_le_bytes([source[0], source[1], source[2], source[3]]);
            Triangle {
                indices,
                source_primitive,
            }
        })
        .collect();
    Mesh::new(positions, triangles).map_err(rejected)
}

fn position_bounds(scene: &Scene) -> Option<([f64; 3], [f64; 3])> {
    let mut positions = scene.objects().map(|(_, t)| t.position.map(f64::from));
    let first = positions.next()?;
    Some(
        positions.fold((first, first), |(mut min, mut max), position| {
            for axis in 0..3 {
                min[axis] = min[axis].min(position[axis]);
                max[axis] = max[axis].max(position[axis]);
            }
            (min, max)
        }),
    )
}

fn marker_size(scene: &Scene) -> f32 {
    position_bounds(scene).map_or(0.35, |(min, max)| {
        let extent = (0..3).map(|axis| max[axis] - min[axis]).fold(0.0, f64::max);
        (extent * 0.006).clamp(0.35, 10_000.0) as f32
    })
}

fn marker_mesh(radius: f32) -> Result<Mesh> {
    let positions = vec![
        [-radius, 0.0, 0.0],
        [0.0, -radius, 0.0],
        [radius, 0.0, 0.0],
        [0.0, radius, 0.0],
        [0.0, 0.0, -radius],
        [0.0, 0.0, radius],
    ];
    let triangles = [
        [0, 1, 4],
        [1, 2, 4],
        [2, 3, 4],
        [3, 0, 4],
        [1, 0, 5],
        [2, 1, 5],
        [3, 2, 5],
        [0, 3, 5],
    ]
    .into_iter()
    .enumerate()
    .map(|(i, indices)| Triangle {
        indices,
        source_primitive: i as u32,
    })
    .collect();
    Mesh::new(positions, triangles).map_err(rejected)
}
