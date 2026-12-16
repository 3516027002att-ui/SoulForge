use soulforge_scene::*;
use std::sync::Arc;

const A: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 256,
};
const B: ObjectKey = ObjectKey {
    family: Family::Part,
    offset: 512,
};
const LAYOUT: ViewportLayout = ViewportLayout {
    epoch: 1,
    width: 80,
    height: 60,
};
const CAMERA: Camera = Camera {
    center: [0.0, 0.0, 0.0],
    yaw_radians: 0.0,
    pitch_radians: 0.0,
    pixels_per_unit: 20.0,
};

fn scene() -> Scene {
    let object = |key, z| SceneObject {
        key,
        label: "same".into(),
        transform: Transform {
            position: [0.0, 0.0, z],
            rotation_degrees: Some([0.0; 3]),
            scale: Some([1.0; 3]),
        },
    };
    Scene::open(
        Source {
            mount: "mount-A".into(),
            resource: "sample-map".into(),
            layer: SourceLayer::Project,
            revision: "map-A".into(),
            outer_revision: None,
        },
        vec![object(A, 0.0), object(B, 2.0)],
    )
    .unwrap()
}

fn quad(left: f32, right: f32, first: u32) -> Arc<Mesh> {
    Arc::new(
        Mesh::new(
            vec![
                [left, -1.0, 0.0],
                [right, -1.0, 0.0],
                [left, 1.0, 0.0],
                [right, 1.0, 0.0],
            ],
            vec![
                Triangle {
                    indices: [0, 1, 2],
                    source_primitive: first,
                },
                Triangle {
                    indices: [2, 1, 3],
                    source_primitive: first + 1,
                },
            ],
        )
        .unwrap(),
    )
}

fn item(key: ObjectKey, mesh: Arc<Mesh>, role: DrawRole, color: [u8; 3]) -> DrawItem {
    DrawItem {
        key,
        mesh,
        role,
        color,
    }
}

#[test]
fn a_ray_through_the_drawn_doorway_hits_the_actual_rear_surface() {
    let s = scene();
    let mut v = Viewport::default();
    let frame = v
        .render(
            &s,
            LAYOUT,
            CAMERA,
            &[
                item(A, quad(-1.0, -0.4, 10), DrawRole::Surface, [230, 110, 65]),
                item(A, quad(0.4, 1.0, 20), DrawRole::Surface, [230, 110, 65]),
                item(B, quad(-0.8, 0.8, 30), DrawRole::Surface, [100, 150, 225]),
            ],
        )
        .unwrap();
    let at = |x: usize| &frame.rgba[(30 * 80 + x) * 4..(30 * 80 + x + 1) * 4];
    assert_eq!(at(40), &[100, 150, 225, 255]);
    assert_eq!(at(28), &[230, 110, 65, 255]);
    v.present(&s, frame.stamp).unwrap();
    let middle = v.hit(&s, frame.stamp, 1, 40, 30).unwrap().unwrap();
    assert_eq!(middle.key, B);
    assert!(matches!(middle.element, HitElement::Surface(30 | 31)));
    let left = v.hit(&s, frame.stamp, 2, 28, 30).unwrap().unwrap();
    assert_eq!(left.key, A);
    assert!(matches!(left.element, HitElement::Surface(10 | 11)));
    let right = v.hit(&s, frame.stamp, 3, 52, 30).unwrap().unwrap();
    assert_eq!(right.key, A);
    assert_ne!(left.draw, right.draw);
    assert!(matches!(right.element, HitElement::Surface(20 | 21)));
}

#[test]
fn a_rendered_but_unpresented_frame_has_no_pick_authority() {
    let s = scene();
    let mut v = Viewport::default();
    let draws = [item(
        B,
        quad(-0.8, 0.8, 50),
        DrawRole::PlacementMarker,
        [255, 210, 40],
    )];
    let first = v.render(&s, LAYOUT, CAMERA, &draws).unwrap();
    assert_eq!(
        v.hit(&s, first.stamp, 1, 40, 30),
        Err(ViewportError::StaleFrame)
    );
    v.present(&s, first.stamp).unwrap();
    let pending = v.render(&s, LAYOUT, CAMERA, &draws).unwrap();
    assert_eq!(
        v.hit(&s, pending.stamp, 1, 40, 30),
        Err(ViewportError::StaleFrame)
    );
    assert_eq!(
        v.hit(&s, first.stamp, 1, 40, 30).unwrap(),
        Some(Hit {
            key: B,
            draw: 0,
            element: HitElement::PlacementMarker,
        })
    );
    v.present(&s, pending.stamp).unwrap();
    assert_eq!(
        v.hit(&s, first.stamp, 2, 40, 30),
        Err(ViewportError::StaleFrame)
    );
    assert_eq!(
        v.hit(&s, pending.stamp, 1, 40, 30),
        Err(ViewportError::StalePick)
    );
}

#[test]
fn resize_and_draft_edit_each_revoke_old_frame_hits() {
    let mut s = scene();
    let mut v = Viewport::default();
    let draws = [item(B, quad(-0.5, 0.5, 2), DrawRole::Surface, [20, 30, 40])];
    let first = v.render(&s, LAYOUT, CAMERA, &draws).unwrap();
    v.present(&s, first.stamp).unwrap();
    let resized = ViewportLayout {
        epoch: 2,
        width: 60,
        height: 60,
    };
    let second = v.render(&s, resized, CAMERA, &draws).unwrap();
    assert_eq!(
        v.hit(&s, first.stamp, 1, 40, 30),
        Err(ViewportError::StaleFrame)
    );
    v.present(&s, second.stamp).unwrap();
    s.set(s.stamp(), B, Field::Position(Axis::X), 4.0).unwrap();
    assert_eq!(
        v.hit(&s, second.stamp, 1, 30, 30),
        Err(ViewportError::StaleFrame)
    );
}

#[test]
fn bad_triangles_cannot_be_rendered_as_confirmed_source_primitives() {
    assert_eq!(
        Mesh::new(
            vec![[0.0; 3]],
            vec![Triangle {
                indices: [0, 1, 2],
                source_primitive: 0
            }]
        )
        .err(),
        Some(ViewportError::InvalidGeometry)
    );
}

#[test]
fn a_project_texture_uses_native_uv_without_changing_the_picked_primitive() {
    let mut view = Viewport::default();
    let s = scene();
    let draw = [item(
        A,
        quad(-1.0, 1.0, 71),
        DrawRole::Surface,
        [152, 120, 85],
    )];
    let pixels = vec![
        255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
    ];
    let uv: Arc<[[f32; 2]]> = vec![[0.0, 1.0], [1.0, 1.0], [0.0, 0.0], [1.0, 0.0]].into();
    let layer =
        DrawTexturePreview::new(0, 2, 2, pixels.clone(), Arc::clone(&uv), WrapMode::Clamp).unwrap();
    let frame = view
        .render_with_texture(&s, LAYOUT, CAMERA, &draw, Some(&layer))
        .unwrap();
    let at = |x: usize, y: usize| &frame.rgba[(y * 80 + x) * 4..(y * 80 + x + 1) * 4];
    assert_eq!(at(27, 17), &[255, 0, 0, 255]);
    assert_eq!(at(53, 17), &[0, 255, 0, 255]);
    assert_eq!(at(27, 43), &[0, 0, 255, 255]);
    assert_eq!(at(53, 43), &[255, 255, 0, 255]);
    view.present(&s, frame.stamp).unwrap();
    assert_eq!(
        view.hit(&s, frame.stamp, 1, 27, 43)
            .unwrap()
            .unwrap()
            .element,
        HitElement::Surface(71)
    );

    let mut transparent = pixels;
    transparent[3] = 0;
    assert!(matches!(
        DrawTexturePreview::new(0, 2, 2, transparent, uv, WrapMode::Clamp),
        Err(ViewportError::InvalidGeometry)
    ));
}
