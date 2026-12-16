//! Byte-exact paint drafts for one proven DX10 RGBA8 2D DDS subresource.
//! Header structure: <https://learn.microsoft.com/en-us/windows/win32/direct3ddds/dds-header>
//! DX10 fields: <https://learn.microsoft.com/en-us/windows/win32/direct3ddds/dds-header-dxt10>
//! The original DDS allocation is kept even where no fields are modeled.

use crate::{StateStamp, document::next_scene_id};
use std::collections::{BTreeSet, VecDeque};
use std::ops::Range;

const DATA_START: usize = 148;
const MAX_PIXELS: usize = 1_048_576;
const MAX_DDS: usize = 8 * 1024 * 1024;
const MAX_RADIUS: u32 = 32;
const MAX_STROKES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextureError {
    Capacity,
    UnsupportedDds,
    IncompleteDds,
    BadBrush,
    StaleState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelSpace {
    Linear,
    Srgb,
}
pub struct MipImage {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}
struct Mip {
    width: u32,
    height: u32,
    span: Range<usize>,
}

pub struct TextureDraft {
    original: Vec<u8>,
    edited: Vec<u8>,
    mips: Vec<Mip>,
    space: PixelSpace,
    alpha: u32,
    state: StateStamp,
    changed: BTreeSet<usize>,
    undo: VecDeque<Vec<(usize, [u8; 4])>>,
}

fn read(bytes: &[u8], at: usize) -> Result<u32, TextureError> {
    let data = bytes.get(at..at + 4).ok_or(TextureError::IncompleteDds)?;
    Ok(u32::from_le_bytes(
        data.try_into().map_err(|_| TextureError::IncompleteDds)?,
    ))
}

impl TextureDraft {
    pub fn open_standalone(bytes: Vec<u8>) -> Result<Self, TextureError> {
        let mip_count = read(&bytes, 28)?.max(1);
        Self::open(bytes, mip_count)
    }

    pub fn open(bytes: Vec<u8>, expected_mips: u32) -> Result<Self, TextureError> {
        if bytes.len() > MAX_DDS {
            return Err(TextureError::Capacity);
        }
        if bytes.len() < DATA_START {
            return Err(TextureError::IncompleteDds);
        }
        if bytes.get(..4) != Some(b"DDS ")
            || read(&bytes, 4)? != 124
            || read(&bytes, 76)? != 32
            || read(&bytes, 80)? != 0x4
            || bytes.get(84..88) != Some(b"DX10")
            || read(&bytes, 112)? != 0
            || read(&bytes, 132)? != 3
            || read(&bytes, 136)? != 0
            || read(&bytes, 140)? != 1
            || read(&bytes, 24)? > 1
        {
            return Err(TextureError::UnsupportedDds);
        }
        let space = match read(&bytes, 128)? {
            28 => PixelSpace::Linear,
            29 => PixelSpace::Srgb,
            _ => return Err(TextureError::UnsupportedDds),
        };
        let alpha = read(&bytes, 144)?;
        if !matches!(alpha, 0 | 1 | 3) {
            return Err(TextureError::UnsupportedDds);
        }
        let (width, height) = (read(&bytes, 16)?, read(&bytes, 12)?);
        let flags = read(&bytes, 8)?;
        if width == 0
            || height == 0
            || flags & 0b1110 != 0b1110
            || flags & 0x88_0000 != 0
            || read(&bytes, 20)? != width.checked_mul(4).ok_or(TextureError::Capacity)?
        {
            return Err(TextureError::UnsupportedDds);
        }
        if u64::from(width) * u64::from(height) > MAX_PIXELS as u64 || width > 2048 || height > 2048
        {
            return Err(TextureError::Capacity);
        }
        let stated_mips = read(&bytes, 28)?;
        let count = stated_mips.max(1);
        if (flags & 0x2_0000 != 0 && stated_mips == 0)
            || count != expected_mips
            || count > width.max(height).ilog2() + 1
        {
            return Err(TextureError::UnsupportedDds);
        }
        let mut mips = Vec::with_capacity(count as usize);
        let mut start = DATA_START;
        for mip in 0..count {
            let w = (width >> mip).max(1);
            let h = (height >> mip).max(1);
            let end = start
                .checked_add((w * h * 4) as usize)
                .ok_or(TextureError::Capacity)?;
            if end > bytes.len() {
                return Err(TextureError::IncompleteDds);
            }
            mips.push(Mip {
                width: w,
                height: h,
                span: start..end,
            });
            start = end;
        }
        Ok(Self {
            edited: bytes.clone(),
            original: bytes,
            mips,
            space,
            alpha,
            state: StateStamp {
                scene: next_scene_id().map_err(|_| TextureError::Capacity)?,
                serial: 0,
            },
            changed: BTreeSet::new(),
            undo: VecDeque::new(),
        })
    }

    pub fn stamp(&self) -> StateStamp {
        self.state
    }
    pub fn space(&self) -> PixelSpace {
        self.space
    }
    pub fn alpha_editable(&self) -> bool {
        self.alpha == 1
    }
    pub fn mip_count(&self) -> usize {
        self.mips.len()
    }
    pub fn changed_pixels(&self) -> usize {
        self.changed.len()
    }

    pub fn preview(&self, mip: usize) -> Result<MipImage, TextureError> {
        let source = self.mips.get(mip).ok_or(TextureError::BadBrush)?;
        let mut pixels = self.edited[source.span.clone()].to_vec();
        if self.space == PixelSpace::Linear {
            let lut = std::array::from_fn::<u8, 256, _>(|value| {
                let linear = value as f64 / 255.0;
                let srgb = if linear <= 0.0031308 {
                    linear * 12.92
                } else {
                    1.055 * linear.powf(1.0 / 2.4) - 0.055
                };
                (srgb * 255.0).round() as u8
            });
            for pixel in pixels.chunks_exact_mut(4) {
                for channel in &mut pixel[..3] {
                    *channel = lut[*channel as usize];
                }
            }
        }
        if self.alpha == 3 {
            for pixel in pixels.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
        Ok(MipImage {
            width: source.width,
            height: source.height,
            pixels,
        })
    }

    pub fn paint(
        &mut self,
        stamp: StateStamp,
        mip: usize,
        x: u32,
        y: u32,
        radius: u32,
        rgb: [u8; 3],
        alpha: Option<u8>,
    ) -> Result<(), TextureError> {
        self.validate(stamp)?;
        let target = self.mips.get(mip).ok_or(TextureError::BadBrush)?;
        let (width, height, start) = (target.width, target.height, target.span.start);
        if x >= width
            || y >= height
            || radius > MAX_RADIUS
            || alpha.is_some() && !self.alpha_editable()
        {
            return Err(TextureError::BadBrush);
        }
        let mut edits = Vec::new();
        for py in y.saturating_sub(radius)..=(y + radius).min(height - 1) {
            for px in x.saturating_sub(radius)..=(x + radius).min(width - 1) {
                let dx = px.abs_diff(x);
                let dy = py.abs_diff(y);
                if dx * dx + dy * dy > radius * radius {
                    continue;
                }
                let at = start + ((py * width + px) * 4) as usize;
                let old: [u8; 4] = self.edited[at..at + 4]
                    .try_into()
                    .expect("verified pixel range");
                let next = [rgb[0], rgb[1], rgb[2], alpha.unwrap_or(old[3])];
                if old != next {
                    edits.push((at, old, next));
                }
            }
        }
        if edits.is_empty() {
            return Ok(());
        }
        self.advance()?;
        if self.undo.len() == MAX_STROKES {
            self.undo.pop_front();
        }
        for (at, _, value) in &edits {
            self.set_pixel(*at, *value);
        }
        self.undo
            .push_back(edits.into_iter().map(|(at, old, _)| (at, old)).collect());
        Ok(())
    }

    pub fn undo(&mut self, stamp: StateStamp) -> Result<(), TextureError> {
        self.validate(stamp)?;
        if self.undo.is_empty() {
            return Ok(());
        }
        self.advance()?;
        for (offset, data) in self.undo.pop_back().expect("validated stroke") {
            self.set_pixel(offset, data);
        }
        Ok(())
    }

    pub fn export_dds(&self, stamp: StateStamp) -> Result<&[u8], TextureError> {
        self.validate(stamp)?;
        Ok(&self.edited)
    }

    fn validate(&self, stamp: StateStamp) -> Result<(), TextureError> {
        if stamp != self.state {
            return Err(TextureError::StaleState);
        }
        Ok(())
    }
    fn advance(&mut self) -> Result<(), TextureError> {
        self.state.serial = self
            .state
            .serial
            .checked_add(1)
            .ok_or(TextureError::Capacity)?;
        Ok(())
    }
    fn set_pixel(&mut self, offset: usize, bytes: [u8; 4]) {
        self.edited[offset..offset + 4].copy_from_slice(&bytes);
        if self.original[offset..offset + 4] == bytes {
            self.changed.remove(&offset);
        } else {
            self.changed.insert(offset);
        }
    }
}
