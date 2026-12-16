use crate::wire::{NativeStamp, invalid, rejected};
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use soulforge_scene::{PixelSpace, TextureDraft};

#[napi(object)]
pub struct NativeTextureImage {
    pub stamp: NativeStamp,
    pub rgba: Buffer,
    pub width: u32,
    pub height: u32,
    pub mip: u32,
    pub mip_count: u32,
    pub space: String,
    pub alpha_editable: bool,
    pub changed_pixels: u32,
}
#[napi(object)]
pub struct NativeTextureBrush {
    pub mip: f64,
    pub x: f64,
    pub y: f64,
    pub radius: f64,
    pub rgb: Vec<f64>,
    pub alpha: Option<f64>,
}
fn natural(value: f64, limit: u32) -> Result<u32> {
    if value >= 0.0 && value <= f64::from(limit) && value.fract() == 0.0 {
        Ok(value as u32)
    } else {
        Err(invalid("BadBrush"))
    }
}

#[napi]
pub struct NativeTexture {
    draft: TextureDraft,
}
#[napi]
impl NativeTexture {
    #[napi(constructor)]
    pub fn open(dds: Buffer, expected_mips: f64) -> Result<Self> {
        if dds.len() > 8 * 1024 * 1024 {
            return Err(invalid("Capacity"));
        }
        Ok(Self {
            draft: TextureDraft::open(dds.to_vec(), natural(expected_mips, 32)?)
                .map_err(rejected)?,
        })
    }

    #[napi]
    pub fn frame(&self, mip: f64) -> Result<NativeTextureImage> {
        let mip = natural(mip, 32)?;
        let image = self.draft.preview(mip as usize).map_err(rejected)?;
        Ok(NativeTextureImage {
            stamp: self.draft.stamp().into(),
            rgba: image.pixels.into(),
            width: image.width,
            height: image.height,
            mip,
            mip_count: self.draft.mip_count() as u32,
            space: match self.draft.space() {
                PixelSpace::Linear => "linear",
                PixelSpace::Srgb => "srgb",
            }
            .into(),
            alpha_editable: self.draft.alpha_editable(),
            changed_pixels: self.draft.changed_pixels() as u32,
        })
    }

    #[napi]
    pub fn paint(
        &mut self,
        stamp: NativeStamp,
        brush: NativeTextureBrush,
    ) -> Result<NativeTextureImage> {
        let mip = natural(brush.mip, 32)?;
        let [r, g, b] = <[f64; 3]>::try_from(brush.rgb).map_err(|_| invalid("BadBrush"))?;
        let channel = |value| natural(value, 255).map(|value| value as u8);
        self.draft
            .paint(
                stamp.try_into()?,
                mip as usize,
                natural(brush.x, 2048)?,
                natural(brush.y, 2048)?,
                natural(brush.radius, 32)?,
                [channel(r)?, channel(g)?, channel(b)?],
                brush.alpha.map(channel).transpose()?,
            )
            .map_err(rejected)?;
        self.frame(f64::from(mip))
    }

    #[napi]
    pub fn undo(&mut self, stamp: NativeStamp, mip: f64) -> Result<NativeTextureImage> {
        let level = natural(mip, 32)?;
        if level as usize >= self.draft.mip_count() {
            return Err(invalid("BadBrush"));
        }
        self.draft.undo(stamp.try_into()?).map_err(rejected)?;
        self.frame(mip)
    }

    #[napi]
    pub fn export_dds(&self, stamp: NativeStamp) -> Result<Buffer> {
        Ok(self
            .draft
            .export_dds(stamp.try_into()?)
            .map_err(rejected)?
            .to_vec()
            .into())
    }
}
