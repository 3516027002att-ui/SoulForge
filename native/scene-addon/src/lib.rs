//! Electron/Node binds directly to one Rust scene per document instance.
//! The host supplies only known format projections. This module has no game
//! decoder, path access, process integration, or file mutation capability.

mod wire;

use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use soulforge_scene::{DrawItem, DrawRole, Mesh, Scene, SceneObject, Triangle, Viewport};
use std::sync::Arc;
use wire::*;

#[napi(object)]
pub struct NativeState {
    pub stamp: NativeStamp,
    pub selected: Option<NativeObject>,
    pub dirty: bool,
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
pub struct NativeChange {
    pub key: NativeKey,
    pub field: String,
    pub before: u32,
    pub after: u32,
}

#[napi]
pub struct NativeScene {
    scene: Scene,
    viewport: Viewport,
    markers: Vec<DrawItem>,
}

#[napi]
impl NativeScene {
    #[napi(constructor)]
    pub fn open(source: NativeSource, objects: Vec<NativeObject>) -> Result<Self> {
        if objects.len() > soulforge_scene::MAX_OBJECTS {
            return Err(invalid("Capacity"));
        }
        let objects = objects
            .into_iter()
            .map(SceneObject::try_from)
            .collect::<Result<Vec<_>>>()?;
        let scene = Scene::open(source.try_into()?, objects).map_err(rejected)?;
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
            markers,
        })
    }

    #[napi]
    pub fn reset_view(&mut self) {
        self.viewport = Viewport::default();
    }

    #[napi]
    pub fn state(&self) -> NativeState {
        NativeState {
            stamp: self.scene.stamp().into(),
            selected: self
                .scene
                .selection()
                .and_then(|key| self.scene.object(key))
                .map(Into::into),
            dirty: self.scene.is_dirty(),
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
        position_bounds(&self.scene).map(|(min, max)| NativeBounds {
            min: min.into(),
            max: max.into(),
        })
    }

    #[napi]
    pub fn select(&mut self, stamp: NativeStamp, key: Option<NativeKey>) -> Result<NativeState> {
        self.scene
            .select(stamp.try_into()?, key.map(TryInto::try_into).transpose()?)
            .map_err(rejected)?;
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
        self.scene.undo(stamp.try_into()?).map_err(rejected)?;
        Ok(self.state())
    }

    #[napi]
    pub fn redo(&mut self, stamp: NativeStamp) -> Result<NativeState> {
        self.scene.redo(stamp.try_into()?).map_err(rejected)?;
        Ok(self.state())
    }

    #[napi]
    pub fn draft(&self) -> Vec<NativeChange> {
        self.scene
            .draft_changes()
            .into_iter()
            .map(|change| NativeChange {
                key: change.key.into(),
                field: field_name(change.field),
                before: change.before,
                after: change.after,
            })
            .collect()
    }

    #[napi]
    pub fn frame(&mut self, layout: NativeLayout, camera: NativeCamera) -> Result<NativeImage> {
        let output = self
            .viewport
            .render(
                &self.scene,
                layout.try_into()?,
                camera.try_into()?,
                &self.markers,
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
        Ok(self.state())
    }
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
