//! Bounded orthographic CPU fallback. It is also the reference for the
//! meaning of a displayed pixel, not a map streaming or GPU benchmark.

use std::collections::HashSet;
use std::sync::Arc;

use glam::{DQuat, DVec3, EulerRot};

use crate::document::next_scene_id;
use crate::{ObjectKey, Scene, StateStamp, Transform};

const MAX_PIXELS: usize = 1_048_576;
const MAX_TRIANGLES: usize = 300_000;
const MAX_VERTICES: usize = 900_000;
const MAX_PIXEL_CANDIDATES: usize = 48_000_000;
const CLEAR: [u8; 4] = [22, 27, 35, 255];
const NO_HIT: u32 = u32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewportError {
    InvalidGeometry,
    InvalidLayout,
    InvalidCamera,
    Capacity,
    StaleFrame,
    StalePick,
    MissingObject,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Triangle {
    pub indices: [u32; 3],
    /// Native primitive identity, deliberately independent of this array index.
    pub source_primitive: u32,
}

#[derive(Clone)]
pub struct Mesh {
    positions: Box<[[f32; 3]]>,
    triangles: Arc<[Triangle]>,
}

impl Mesh {
    pub fn positions(&self) -> &[[f32; 3]] {
        &self.positions
    }

    pub(crate) fn triangles(&self) -> &[Triangle] {
        &self.triangles
    }

    pub fn triangle_count(&self) -> usize {
        self.triangles.len()
    }

    pub fn with_positions(&self, positions: Vec<[f32; 3]>) -> Result<Self, ViewportError> {
        if positions.len() != self.positions.len()
            || !positions.iter().flatten().copied().all(f32::is_finite)
        {
            return Err(ViewportError::InvalidGeometry);
        }
        Ok(Self {
            positions: positions.into(),
            triangles: Arc::clone(&self.triangles),
        })
    }

    // Only the validated dense skin projection can exchange positions. The
    // shared primitive table and any already presented pixel map stay immutable.
    pub(crate) fn swap_validated_positions(&mut self, staging: &mut Vec<[f32; 3]>) {
        debug_assert_eq!(staging.len(), self.positions.len());
        let next = std::mem::take(staging).into_boxed_slice();
        *staging = std::mem::replace(&mut self.positions, next).into_vec();
    }

    pub fn source_vertices(&self, primitive: u32) -> Option<[u32; 3]> {
        // This is a click-only lookup, never a per-pixel or per-frame pass.
        self.triangles
            .iter()
            .find(|tri| tri.source_primitive == primitive)
            .map(|tri| tri.indices)
    }

    pub fn bounds(&self) -> ([f64; 3], [f64; 3]) {
        let first = self.positions[0].map(f64::from);
        self.positions
            .iter()
            .skip(1)
            .fold((first, first), |(mut min, mut max), point| {
                for i in 0..3 {
                    min[i] = min[i].min(f64::from(point[i]));
                    max[i] = max[i].max(f64::from(point[i]));
                }
                (min, max)
            })
    }

    pub fn new(positions: Vec<[f32; 3]>, triangles: Vec<Triangle>) -> Result<Self, ViewportError> {
        if positions.len() > MAX_VERTICES || triangles.len() > MAX_TRIANGLES {
            return Err(ViewportError::Capacity);
        }
        if positions.is_empty()
            || triangles.is_empty()
            || !positions.iter().flatten().copied().all(f32::is_finite)
        {
            return Err(ViewportError::InvalidGeometry);
        }
        let mut unique = HashSet::with_capacity(triangles.len());
        for triangle in &triangles {
            if !triangle
                .indices
                .into_iter()
                .all(|i| (i as usize) < positions.len())
                || !unique.insert(triangle.source_primitive)
            {
                return Err(ViewportError::InvalidGeometry);
            }
        }
        Ok(Self {
            positions: positions.into(),
            triangles: triangles.into(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawRole {
    Surface,
    PlacementMarker,
}

pub struct DrawItem {
    pub key: ObjectKey,
    pub mesh: Arc<Mesh>,
    pub role: DrawRole,
    pub color: [u8; 3],
}

#[derive(Clone, Copy)]
pub enum WrapMode {
    Clamp,
    Repeat,
}

/// A disposable project preview, not a game material or shader declaration.
/// Only opaque data is accepted so the visible pixel and native hit agree.
pub struct DrawTexturePreview {
    draw: usize,
    width: usize,
    height: usize,
    rgba: Box<[u8]>,
    uv: Arc<[[f32; 2]]>,
    wrap: WrapMode,
}

impl DrawTexturePreview {
    pub fn new(
        draw: usize,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
        uv: Arc<[[f32; 2]]>,
        wrap: WrapMode,
    ) -> Result<Self, ViewportError> {
        let expected = u64::from(width) * u64::from(height);
        if width == 0
            || height == 0
            || expected > MAX_PIXELS as u64
            || rgba.len() as u64 != expected * 4
            || rgba.chunks_exact(4).any(|pixel| pixel[3] != 255)
            || uv.is_empty()
            || !uv.iter().flatten().copied().all(f32::is_finite)
        {
            return Err(ViewportError::InvalidGeometry);
        }
        Ok(Self {
            draw,
            width: width as usize,
            height: height as usize,
            rgba: rgba.into(),
            uv,
            wrap,
        })
    }
    fn sample(&self, uv: [[f32; 2]; 3], w: [f64; 3], inv_area: f64) -> &[u8] {
        let [u, v] = std::array::from_fn(|i| {
            let raw = (w[0] * f64::from(uv[0][i])
                + w[1] * f64::from(uv[1][i])
                + w[2] * f64::from(uv[2][i]))
                * inv_area;
            match self.wrap {
                WrapMode::Clamp => raw.clamp(0.0, 1.0),
                WrapMode::Repeat => raw.rem_euclid(1.0),
            }
        });
        let x = ((u * self.width as f64) as usize).min(self.width - 1);
        let y = ((v * self.height as f64) as usize).min(self.height - 1);
        let offset = (y * self.width + x) * 4;
        &self.rgba[offset..offset + 4]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ViewportLayout {
    pub epoch: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Camera {
    pub center: [f32; 3],
    pub yaw_radians: f32,
    pub pitch_radians: f32,
    pub pixels_per_unit: f32,
}
impl Camera {
    fn is_valid(self) -> bool {
        self.center.into_iter().all(f32::is_finite)
            && self.yaw_radians.is_finite()
            && self.pitch_radians.is_finite()
            && self.pixels_per_unit.is_finite()
            && (1e-9..=1e7).contains(&self.pixels_per_unit)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameStamp {
    pub viewport: u64,
    pub scene: StateStamp,
    pub sequence: u64,
    pub layout: ViewportLayout,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HitElement {
    Surface(u32),
    PlacementMarker,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hit {
    pub key: ObjectKey,
    pub draw: u32,
    pub element: HitElement,
}
pub struct Image {
    pub stamp: FrameStamp,
    pub rgba: Vec<u8>,
}

struct FrameMap {
    stamp: FrameStamp,
    hit_table: Vec<Hit>,
    pixel_hits: Vec<u32>,
}

#[derive(Default)]
pub struct Viewport {
    id: Option<u64>,
    layout: Option<ViewportLayout>,
    sequence: u64,
    seen_click: u64,
    pending: Option<FrameMap>,
    presented: Option<FrameMap>,
}

impl Viewport {
    /// Exact expanded per-frame limits shared by projection admission and render.
    pub fn fits_geometry(vertices: usize, triangles: usize) -> bool {
        vertices <= MAX_VERTICES && triangles <= MAX_TRIANGLES
    }

    pub fn render(
        &mut self,
        scene: &Scene,
        layout: ViewportLayout,
        camera: Camera,
        draws: &[DrawItem],
    ) -> Result<Image, ViewportError> {
        self.render_with_texture(scene, layout, camera, draws, None)
    }

    pub fn render_with_texture(
        &mut self,
        scene: &Scene,
        layout: ViewportLayout,
        camera: Camera,
        draws: &[DrawItem],
        preview: Option<&DrawTexturePreview>,
    ) -> Result<Image, ViewportError> {
        let pixel_count = (layout.width as usize)
            .checked_mul(layout.height as usize)
            .ok_or(ViewportError::Capacity)?;
        if layout.epoch == 0
            || layout.width == 0
            || layout.height == 0
            || layout.width > 2048
            || layout.height > 2048
            || pixel_count > MAX_PIXELS
            || self.layout.is_some_and(|old| {
                layout.epoch < old.epoch || (layout.epoch == old.epoch && layout != old)
            })
        {
            return Err(ViewportError::InvalidLayout);
        }
        if !camera.is_valid() {
            return Err(ViewportError::InvalidCamera);
        }
        if let Some(preview) = preview {
            if !draws.get(preview.draw).is_some_and(|row| {
                row.role == DrawRole::Surface && row.mesh.positions.len() == preview.uv.len()
            }) {
                return Err(ViewportError::InvalidGeometry);
            }
        }
        if self.layout != Some(layout) {
            self.layout = Some(layout);
            self.pending = None;
            self.presented = None;
        }
        let mut count = 0usize;
        let mut vertices = 0usize;
        for draw in draws {
            count = count
                .checked_add(draw.mesh.triangles.len())
                .ok_or(ViewportError::Capacity)?;
            vertices = vertices
                .checked_add(draw.mesh.positions.len())
                .ok_or(ViewportError::Capacity)?;
        }
        if !Self::fits_geometry(vertices, count) {
            return Err(ViewportError::Capacity);
        }

        let viewport = match self.id {
            Some(id) => id,
            None => {
                let id = next_scene_id().map_err(|_| ViewportError::Capacity)?;
                self.id = Some(id);
                id
            }
        };
        let sequence = self
            .sequence
            .checked_add(1)
            .ok_or(ViewportError::Capacity)?;
        let stamp = FrameStamp {
            viewport,
            scene: scene.stamp(),
            sequence,
            layout,
        };
        let mut raster = Raster {
            layout,
            rgba: CLEAR.repeat(pixel_count),
            depth: vec![f64::INFINITY; pixel_count],
            pixel_hits: vec![NO_HIT; pixel_count],
            remaining: MAX_PIXEL_CANDIDATES,
        };
        let mut hits = Vec::with_capacity(count);
        let view = DQuat::from_rotation_x(f64::from(camera.pitch_radians))
            * DQuat::from_rotation_y(f64::from(camera.yaw_radians));
        let position = DVec3::from_array(camera.center.map(f64::from));
        let pixels_per_unit = f64::from(camera.pixels_per_unit);
        let mid_x = f64::from(layout.width) * 0.5;
        let mid_y = f64::from(layout.height) * 0.5;
        let mut screen = Vec::new();
        for (draw_index, draw) in draws.iter().enumerate() {
            let texture = preview.filter(|preview| preview.draw == draw_index);
            let transform = scene
                .transform(draw.key)
                .ok_or(ViewportError::MissingObject)?;
            let (scale, rotation, translation) = match draw.role {
                DrawRole::Surface => render_transform(transform),
                DrawRole::PlacementMarker => (
                    DVec3::ONE,
                    DQuat::IDENTITY,
                    DVec3::from_array(transform.position.map(f64::from)),
                ),
            };
            screen.clear();
            screen.extend(draw.mesh.positions.iter().map(|p| {
                let world = rotation * (DVec3::from_array(p.map(f64::from)) * scale) + translation;
                let local = view * (world - position);
                DVec3::new(
                    local.x * pixels_per_unit + mid_x,
                    mid_y - local.y * pixels_per_unit,
                    local.z,
                )
            }));
            let color = if scene.selection() == Some(draw.key) {
                draw.color.map(|channel| channel.saturating_add(60))
            } else {
                draw.color
            };
            for tri in draw.mesh.triangles.iter() {
                let vertices = tri.indices.map(|i| screen[i as usize]);
                let id = hits.len() as u32;
                let sample =
                    texture.map(|preview| (preview, tri.indices.map(|i| preview.uv[i as usize])));
                if raster.triangle(vertices, [color[0], color[1], color[2], 255], id, sample)? {
                    hits.push(Hit {
                        key: draw.key,
                        draw: draw_index as u32,
                        element: match draw.role {
                            DrawRole::Surface => HitElement::Surface(tri.source_primitive),
                            DrawRole::PlacementMarker => HitElement::PlacementMarker,
                        },
                    });
                }
            }
        }

        self.sequence = sequence;
        self.pending = Some(FrameMap {
            stamp,
            hit_table: hits,
            pixel_hits: raster.pixel_hits,
        });
        Ok(Image {
            stamp,
            rgba: raster.rgba,
        })
    }

    /// The display consumer must acknowledge the same captured frame it put on screen.
    pub fn present(&mut self, scene: &Scene, stamp: FrameStamp) -> Result<(), ViewportError> {
        scene
            .validate(stamp.scene)
            .map_err(|_| ViewportError::StaleFrame)?;
        if self.pending.as_ref().map(|frame| frame.stamp) != Some(stamp) {
            return Err(ViewportError::StaleFrame);
        }
        self.presented = self.pending.take();
        Ok(())
    }

    pub fn hit(
        &mut self,
        scene: &Scene,
        stamp: FrameStamp,
        sequence: u64,
        x: u32,
        y: u32,
    ) -> Result<Option<Hit>, ViewportError> {
        scene
            .validate(stamp.scene)
            .map_err(|_| ViewportError::StaleFrame)?;
        let frame = self
            .presented
            .as_ref()
            .filter(|frame| frame.stamp == stamp)
            .ok_or(ViewportError::StaleFrame)?;
        if sequence <= self.seen_click {
            return Err(ViewportError::StalePick);
        }
        if x >= stamp.layout.width || y >= stamp.layout.height {
            return Err(ViewportError::InvalidLayout);
        }
        self.seen_click = sequence;
        let pixel = (y as usize) * (stamp.layout.width as usize) + (x as usize);
        Ok(frame
            .hit_table
            .get(frame.pixel_hits[pixel] as usize)
            .copied())
    }
}

fn render_transform(transform: Transform) -> (DVec3, DQuat, DVec3) {
    // Display defaults are used only for rendering. Missing source fields stay absent from drafts.
    let scale = DVec3::from_array(transform.scale.unwrap_or([1.0; 3]).map(f64::from));
    let angles = transform
        .rotation_degrees
        .unwrap_or([0.0; 3])
        .map(|v| f64::from(v).to_radians());
    let rotation = DQuat::from_euler(EulerRot::XYZ, angles[0], angles[1], angles[2]);
    let translation = DVec3::from_array(transform.position.map(f64::from));
    (scale, rotation, translation)
}

struct Raster {
    layout: ViewportLayout,
    rgba: Vec<u8>,
    depth: Vec<f64>,
    pixel_hits: Vec<u32>,
    remaining: usize,
}

impl Raster {
    fn triangle(
        &mut self,
        points: [DVec3; 3],
        color: [u8; 4],
        id: u32,
        sample: Option<(&DrawTexturePreview, [[f32; 2]; 3])>,
    ) -> Result<bool, ViewportError> {
        let [a, b, c] = points;
        let area = edge(a, b, c.x, c.y);
        if !area.is_finite() || area == 0.0 {
            return Ok(false);
        }
        let x_min = a.x.min(b.x).min(c.x).floor().max(0.0);
        let x_end =
            a.x.max(b.x)
                .max(c.x)
                .ceil()
                .min(f64::from(self.layout.width));
        let y_min = a.y.min(b.y).min(c.y).floor().max(0.0);
        let y_end =
            a.y.max(b.y)
                .max(c.y)
                .ceil()
                .min(f64::from(self.layout.height));
        if x_end <= x_min || y_end <= y_min {
            return Ok(false);
        }
        let (x_min, x_end, y_min, y_end) = (
            x_min as usize,
            x_end as usize,
            y_min as usize,
            y_end as usize,
        );
        self.remaining = self
            .remaining
            .checked_sub((x_end - x_min) * (y_end - y_min))
            .ok_or(ViewportError::Capacity)?;
        let dir = area.signum();
        let inv_area = area.recip();
        let step = [b.y - c.y, c.y - a.y, a.y - b.y];
        let mut wrote = false;
        for y in y_min..y_end {
            let yy = y as f64 + 0.5;
            let xx = x_min as f64 + 0.5;
            let mut w = [edge(b, c, xx, yy), edge(c, a, xx, yy), edge(a, b, xx, yy)];
            let base = y * (self.layout.width as usize);
            for x in x_min..x_end {
                if dir * w[0] >= 0.0 && dir * w[1] >= 0.0 && dir * w[2] >= 0.0 {
                    let z = (w[0] * a.z + w[1] * b.z + w[2] * c.z) * inv_area;
                    let i = base + x;
                    if z < self.depth[i] {
                        self.depth[i] = z;
                        self.pixel_hits[i] = id;
                        let visible = sample.map_or(color.as_slice(), |(preview, uv)| {
                            preview.sample(uv, w, inv_area)
                        });
                        self.rgba[i * 4..i * 4 + 4].copy_from_slice(visible);
                        wrote = true;
                    }
                }
                w[0] += step[0];
                w[1] += step[1];
                w[2] += step[2];
            }
        }
        Ok(wrote)
    }
}

fn edge(a: DVec3, b: DVec3, x: f64, y: f64) -> f64 {
    (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x)
}
