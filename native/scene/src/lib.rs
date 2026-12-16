#![forbid(unsafe_code)]

//! SoulForge scene evaluation and drafts, independent of UI and file writers.
//! Input projections describe confirmed source slots. No game files are opened here.

mod document;
mod identity;

pub use document::{MAX_OBJECTS, Scene};
pub use identity::*;

mod viewport;
pub use viewport::*;

mod rig;
mod skin;
pub use rig::*;
pub use skin::*;

mod motion;
pub use motion::*;

mod cooperative;
pub use cooperative::*;

mod texture;
pub use texture::*;
