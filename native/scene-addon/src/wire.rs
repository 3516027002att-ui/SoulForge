use napi::{Error, Result};
use napi_derive::napi;
use soulforge_scene::{
    Axis, Camera, Family, Field, FrameStamp, ObjectKey, SceneObject, Source, SourceLayer,
    StateStamp, Transform, ViewportLayout,
};

#[napi(object)]
pub struct NativeSource {
    pub mount: String,
    pub resource: String,
    pub layer: String,
    pub revision: String,
    pub outer_revision: Option<String>,
}

impl TryFrom<NativeSource> for Source {
    type Error = Error;
    fn try_from(input: NativeSource) -> Result<Self> {
        let layer = match input.layer.as_str() {
            "base" => SourceLayer::Base,
            "overlay" => SourceLayer::Overlay,
            "project" => SourceLayer::Project,
            _ => return Err(invalid("InvalidSourceLayer")),
        };
        Ok(Self {
            mount: input.mount,
            resource: input.resource,
            revision: input.revision,
            layer,
            outer_revision: input.outer_revision,
        })
    }
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeKey {
    pub family: String,
    pub offset: String,
}

impl TryFrom<NativeKey> for ObjectKey {
    type Error = Error;
    fn try_from(input: NativeKey) -> Result<Self> {
        let family = match input.family.as_str() {
            "part" => Family::Part,
            "region" => Family::Region,
            "model" => Family::Model,
            _ => return Err(invalid("InvalidFamily")),
        };
        Ok(Self {
            family,
            offset: number_id(&input.offset)?,
        })
    }
}

impl From<ObjectKey> for NativeKey {
    fn from(key: ObjectKey) -> Self {
        Self {
            family: match key.family {
                Family::Part => "part",
                Family::Region => "region",
                Family::Model => "model",
            }
            .into(),
            offset: key.offset.to_string(),
        }
    }
}

#[napi(object)]
pub struct NativeObject {
    pub key: NativeKey,
    pub label: String,
    pub position: Vec<f64>,
    pub rotation_degrees: Option<Vec<f64>>,
    pub scale: Option<Vec<f64>>,
}
impl TryFrom<NativeObject> for SceneObject {
    type Error = Error;
    fn try_from(input: NativeObject) -> Result<Self> {
        Ok(Self {
            key: input.key.try_into()?,
            label: input.label,
            transform: Transform {
                position: vector(input.position)?,
                rotation_degrees: input.rotation_degrees.map(vector).transpose()?,
                scale: input.scale.map(vector).transpose()?,
            },
        })
    }
}

impl From<SceneObject> for NativeObject {
    fn from(object: SceneObject) -> Self {
        let data = |value: [f32; 3]| Vec::from(value.map(f64::from));
        Self {
            key: object.key.into(),
            label: object.label,
            position: data(object.transform.position),
            rotation_degrees: object.transform.rotation_degrees.map(data),
            scale: object.transform.scale.map(data),
        }
    }
}

#[napi(object)]
pub struct NativeStamp {
    pub scene: String,
    pub serial: String,
}

impl TryFrom<NativeStamp> for StateStamp {
    type Error = Error;
    fn try_from(input: NativeStamp) -> Result<Self> {
        Ok(Self {
            scene: number_id(&input.scene)?,
            serial: number_id(&input.serial)?,
        })
    }
}
impl From<StateStamp> for NativeStamp {
    fn from(value: StateStamp) -> Self {
        Self {
            scene: value.scene.to_string(),
            serial: value.serial.to_string(),
        }
    }
}

#[napi(object)]
pub struct NativeLayout {
    pub epoch: String,
    pub width: u32,
    pub height: u32,
}
impl TryFrom<NativeLayout> for ViewportLayout {
    type Error = Error;
    fn try_from(input: NativeLayout) -> Result<Self> {
        Ok(Self {
            epoch: number_id(&input.epoch)?,
            width: input.width,
            height: input.height,
        })
    }
}
impl From<ViewportLayout> for NativeLayout {
    fn from(value: ViewportLayout) -> Self {
        Self {
            epoch: value.epoch.to_string(),
            width: value.width,
            height: value.height,
        }
    }
}

#[napi(object)]
pub struct NativeCamera {
    pub center: Vec<f64>,
    pub yaw_radians: f64,
    pub pitch_radians: f64,
    pub pixels_per_unit: f64,
}
impl TryFrom<NativeCamera> for Camera {
    type Error = Error;
    fn try_from(input: NativeCamera) -> Result<Self> {
        Ok(Self {
            center: vector(input.center)?,
            yaw_radians: exact_f32(input.yaw_radians)?,
            pitch_radians: exact_f32(input.pitch_radians)?,
            pixels_per_unit: exact_f32(input.pixels_per_unit)?,
        })
    }
}

#[napi(object)]
pub struct NativeFrameStamp {
    pub viewport: String,
    pub state: NativeStamp,
    pub sequence: String,
    pub layout: NativeLayout,
}
impl TryFrom<NativeFrameStamp> for FrameStamp {
    type Error = Error;
    fn try_from(input: NativeFrameStamp) -> Result<Self> {
        Ok(Self {
            viewport: number_id(&input.viewport)?,
            scene: input.state.try_into()?,
            sequence: number_id(&input.sequence)?,
            layout: input.layout.try_into()?,
        })
    }
}
impl From<FrameStamp> for NativeFrameStamp {
    fn from(value: FrameStamp) -> Self {
        Self {
            viewport: value.viewport.to_string(),
            state: value.scene.into(),
            sequence: value.sequence.to_string(),
            layout: value.layout.into(),
        }
    }
}

pub fn decode_field(value: &str) -> Result<Field> {
    let (name, axis) = value
        .split_once('-')
        .ok_or_else(|| invalid("InvalidField"))?;
    let axis = match axis {
        "x" => Axis::X,
        "y" => Axis::Y,
        "z" => Axis::Z,
        _ => return Err(invalid("InvalidField")),
    };
    match name {
        "position" => Ok(Field::Position(axis)),
        "rotation" => Ok(Field::Rotation(axis)),
        "scale" => Ok(Field::Scale(axis)),
        _ => Err(invalid("InvalidField")),
    }
}

pub fn field_name(field: Field) -> String {
    let (name, axis) = match field {
        Field::Position(axis) => ("position", axis),
        Field::Rotation(axis) => ("rotation", axis),
        Field::Scale(axis) => ("scale", axis),
    };
    let axis = match axis {
        Axis::X => 'x',
        Axis::Y => 'y',
        Axis::Z => 'z',
    };
    format!("{name}-{axis}")
}

pub fn number_id(value: &str) -> Result<u64> {
    if value.is_empty()
        || value.len() > 20
        || !value.bytes().all(|b| b.is_ascii_digit())
        || (value.starts_with('0') && value.len() > 1)
    {
        return Err(invalid("InvalidIdentity"));
    }
    value.parse().map_err(|_| invalid("InvalidIdentity"))
}

fn vector(value: Vec<f64>) -> Result<[f32; 3]> {
    let [x, y, z] = <[f64; 3]>::try_from(value).map_err(|_| invalid("InvalidVectorLength"))?;
    Ok([exact_f32(x)?, exact_f32(y)?, exact_f32(z)?])
}

pub fn exact_f32(value: f64) -> Result<f32> {
    let result = value as f32;
    if !result.is_finite() {
        return Err(invalid("InvalidNumber"));
    }
    Ok(result)
}

pub fn invalid(name: &str) -> Error {
    Error::from_reason(format!("SCENE_{name}"))
}
pub fn rejected(error: impl std::fmt::Debug) -> Error {
    invalid(&format!("{error:?}"))
}

#[napi(object)]
pub struct NativeDraftSource {
    pub resource: String,
    pub layer: String,
    pub revision: String,
    pub outer_revision: Option<String>,
}

impl From<&Source> for NativeDraftSource {
    fn from(source: &Source) -> Self {
        NativeDraftSource {
            resource: source.resource.clone(),
            revision: source.revision.clone(),
            layer: match source.layer {
                SourceLayer::Base => "base",
                SourceLayer::Overlay => "overlay",
                SourceLayer::Project => "project",
            }
            .into(),
            outer_revision: source.outer_revision.clone(),
        }
    }
}

impl NativeDraftSource {
    pub(crate) fn bind(self, active: &Source) -> Result<Source> {
        let source = NativeSource {
            mount: active.mount.clone(),
            resource: self.resource,
            revision: self.revision,
            layer: self.layer,
            outer_revision: self.outer_revision,
        };
        let source: Source = source.try_into()?;
        if source != *active {
            return Err(invalid("StaleState"));
        }
        Ok(source)
    }
}

// Receiving a JS number as a napi u32 would silently truncate or wrap it.
pub fn exact_u32(value: f64) -> Result<u32> {
    let encoded = value as u32;
    if f64::from(encoded) != value {
        return Err(invalid("InvalidValue"));
    }
    Ok(encoded)
}

pub fn exact_u8(value: f64) -> Result<u8> {
    u8::try_from(exact_u32(value)?).map_err(|_| invalid("UnsupportedWeights"))
}
