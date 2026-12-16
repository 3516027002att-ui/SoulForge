use soulforge_scene::{PixelSpace, TextureDraft, TextureError};

fn source(format: u32, alpha: u32) -> Vec<u8> {
    let mut bytes = vec![0; 148];
    bytes[..4].copy_from_slice(b"DDS ");
    bytes[84..88].copy_from_slice(b"DX10");
    for (at, value) in [
        (4, 124),
        (8, 0x2_100f),
        (12, 2),
        (16, 2),
        (20, 8),
        (28, 2),
        (76, 32),
        (80, 4),
        (108, 0x40_1008),
        (128, format),
        (132, 3),
        (140, 1),
        (144, alpha),
    ] {
        bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }
    bytes.extend([30, 31, 32, 40].repeat(4));
    bytes.extend([64, 64, 64, 180]);
    bytes.extend([0x99, 0x81]); // opaque tail remains untouched
    bytes
}
#[test]
fn only_pixel_bytes_of_the_chosen_native_level_can_change_and_undo_is_byte_exact() {
    let original = source(29, 1);
    let mut texture = TextureDraft::open(original.clone(), 2).unwrap();
    let opening = texture.stamp();
    assert_eq!(texture.space(), PixelSpace::Srgb);
    texture
        .paint(opening, 0, 1, 0, 0, [99, 51, 0], None)
        .unwrap();
    assert_eq!(texture.changed_pixels(), 1);
    assert!(matches!(
        texture.export_dds(opening),
        Err(TextureError::StaleState)
    ));
    let dds = texture.export_dds(texture.stamp()).unwrap();
    assert_eq!(dds[..152], original[..152]);
    assert_eq!(dds[152..156], [99, 51, 0, 40]);
    assert_eq!(dds[156..], original[156..]);
    texture
        .paint(texture.stamp(), 1, 0, 0, 0, [9, 8, 7], Some(6))
        .unwrap();
    assert_eq!(texture.preview(1).unwrap().pixels, [9, 8, 7, 6]);
    texture.undo(texture.stamp()).unwrap();
    assert_eq!(texture.preview(1).unwrap().pixels, [64, 64, 64, 180]);
    texture.undo(texture.stamp()).unwrap();
    assert_eq!(texture.export_dds(texture.stamp()).unwrap(), original);
}

#[test]
fn declared_linear_preview_is_converted_for_display_but_not_reencoded_on_export() {
    let original = source(28, 0);
    let mut texture = TextureDraft::open(original.clone(), 2).unwrap();
    assert_eq!(texture.preview(1).unwrap().pixels, [137, 137, 137, 180]);
    assert!(matches!(
        texture.paint(texture.stamp(), 1, 0, 0, 0, [9, 8, 7], Some(6)),
        Err(TextureError::BadBrush)
    ));
    assert_eq!(texture.export_dds(texture.stamp()).unwrap(), original);
}

#[test]
fn compression_arrays_inconsistent_pitch_and_short_mips_cannot_enter_the_painter() {
    assert!(matches!(
        TextureDraft::open(source(98, 1), 2),
        Err(TextureError::UnsupportedDds)
    ));
    let original = source(29, 1);
    assert!(matches!(
        TextureDraft::open(original[..167].to_vec(), 2),
        Err(TextureError::IncompleteDds)
    ));
    assert!(matches!(
        TextureDraft::open(original.clone(), 1),
        Err(TextureError::UnsupportedDds)
    ));
    for (at, value) in [(20, 12u32), (24, 2), (136, 4), (140, 2), (144, 2)] {
        let mut wrong = original.clone();
        wrong[at..at + 4].copy_from_slice(&value.to_le_bytes());
        assert!(matches!(
            TextureDraft::open(wrong, 2),
            Err(TextureError::UnsupportedDds)
        ));
    }
}
