#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SceneError {
    InvalidSource,
    InvalidObject,
    DuplicateObject,
    InvalidNumber,
    UnsupportedField,
    MissingObject,
    StaleState,
    DraftPending,
    Capacity,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Family {
    Part,
    Region,
    Model,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectKey {
    pub family: Family,
    pub offset: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceLayer {
    Base,
    Overlay,
    Project,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub mount: String,
    pub resource: String,
    pub layer: SourceLayer,
    pub revision: String,
    pub outer_revision: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct Transform {
    pub position: [f32; 3],
    pub rotation_degrees: Option<[f32; 3]>,
    pub scale: Option<[f32; 3]>,
}

#[derive(Clone, Debug)]
pub struct SceneObject {
    pub key: ObjectKey,
    pub label: String,
    pub transform: Transform,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StateStamp {
    pub scene: u64,
    pub serial: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Axis {
    X,
    Y,
    Z,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Field {
    Position(Axis),
    Rotation(Axis),
    Scale(Axis),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub key: ObjectKey,
    pub field: Field,
    pub before: u32,
    pub after: u32,
}
