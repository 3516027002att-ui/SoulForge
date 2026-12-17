//! Standalone glTF 2.0 skin interchange from an immutable bind mesh.
//! No game writer, filename, external resource or preview pose participates.
use super::{RigError, SkinDraft, StateStamp, UNUSED};
use glam::{DMat4, Mat4, Quat, Vec3};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

pub const MAX_SKIN_GLB_BYTES: usize = 24 * 1024 * 1024;
const FIRST_JOINT: usize = 2;
const MAX_JOINTS: usize = 512;

pub struct BindExport<'a> {
    pub mesh: u32,
    pub face_set: u32,
    pub labels: &'a HashMap<u32, String>,
    pub uv_sets: &'a [Arc<[[f32; 2]]>],
}

// Nodes are typed so the serializer can borrow names and fixed-size arrays.
// Only the small, fixed glTF directory uses a generic JSON representation.
#[derive(Serialize)]
struct Document<'a> {
    #[serde(flatten)]
    directory: Value,
    nodes: Vec<Node<'a>>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Node<'a> {
    Mesh {
        mesh: u32,
        skin: u32,
    },
    Skeleton {
        children: Vec<usize>,
    },
    Joint {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a str>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        children: Vec<usize>,
        translation: [f32; 3],
        rotation: [f32; 4],
        scale: [f32; 3],
        extras: Slot,
    },
}

#[derive(Serialize)]
struct Slot {
    slot: u32,
}

impl SkinDraft {
    /// Export only the bound projection and current normalized weight bytes.
    /// A generic sparse draft cannot be paired with a look-alike topology.
    pub fn export_bind_glb(
        &self,
        expected: StateStamp,
        info: BindExport<'_>,
    ) -> Result<Vec<u8>, RigError> {
        if self.stamp != expected {
            return Err(RigError::Stale);
        }
        let mesh = self.bind_mesh.as_ref().ok_or(RigError::UnsupportedSpace)?;
        let joints = self.rig.len();
        let vertices = self.data.len();
        let faces = mesh.triangle_count();
        if self.revision.len() != 64 || !self.revision.as_bytes().iter().all(u8::is_ascii_hexdigit)
        {
            return Err(RigError::Stale);
        }
        if joints > MAX_JOINTS || info.uv_sets.len() > 4 {
            return Err(RigError::Capacity);
        }
        if info.uv_sets.iter().any(|uv| uv.len() != vertices) {
            return Err(RigError::UnsupportedSpace);
        }
        // The validated projection admits at most 300k vertices / triangles.
        // Vertex records contain f32x3, u16x4, UNORM8x4 and optional f32x2 UVs.
        let stride = 24 + info.uv_sets.len() * 8;
        let index_at = vertices * stride;
        let inverse_at = index_at + faces * 12;
        let source_at = inverse_at + joints * 64;
        let binary_len = source_at + faces * 4;
        let (min, max) = mesh.bounds();
        let mut attributes = json!({"POSITION":0,"JOINTS_0":1,"WEIGHTS_0":2});
        let mut accessors = vec![
            json!({"bufferView":0,"byteOffset":0,"componentType":5126,"count":vertices,"type":"VEC3","min":min,"max":max}),
            json!({"bufferView":0,"byteOffset":12,"componentType":5123,"count":vertices,"type":"VEC4"}),
            json!({"bufferView":0,"byteOffset":20,"componentType":5121,"count":vertices,"normalized":true,"type":"VEC4"}),
            json!({"bufferView":1,"componentType":5125,"count":faces*3,"type":"SCALAR"}),
            json!({"bufferView":2,"componentType":5126,"count":joints,"type":"MAT4"}),
        ];
        for i in 0..info.uv_sets.len() {
            attributes[format!("TEXCOORD_{i}")] = json!(accessors.len());
            accessors.push(json!({"bufferView":0,"byteOffset":24+i*8,"componentType":5126,"count":vertices,"type":"VEC2"}));
        }
        let (nodes, inverses) = self.bind_nodes(info.labels)?;
        let directory = json!({
            "asset":{"version":"2.0","generator":"SoulForge"},
            "scene":0, "scenes":[{"nodes":[0,1]}],
            "skins":[{"skeleton":1,"joints":(FIRST_JOINT..FIRST_JOINT+joints).collect::<Vec<_>>(),"inverseBindMatrices":4}],
            "meshes":[{"primitives":[{"attributes":attributes,"indices":3,
                "extras":{"sourceRevision":self.revision,"mesh":info.mesh,"faceSet":info.face_set,
                    "sourcePrimitiveView":3,"sourcePrimitiveEncoding":"uint32-le","space":"bind-model"}}]}],
            "buffers":[{"byteLength":binary_len}],
            "bufferViews":[
                {"buffer":0,"byteOffset":0,"byteLength":index_at,"byteStride":stride,"target":34962},
                {"buffer":0,"byteOffset":index_at,"byteLength":faces*12,"target":34963},
                {"buffer":0,"byteOffset":inverse_at,"byteLength":joints*64},
                {"buffer":0,"byteOffset":source_at,"byteLength":faces*4}
            ],
            "accessors":accessors,
        });
        let mut header = serde_json::to_vec(&Document { directory, nodes })
            .map_err(|_| RigError::UnsupportedSpace)?;
        header.resize(header.len().next_multiple_of(4), b' ');
        let total = 28 + header.len() + binary_len;
        if total > MAX_SKIN_GLB_BYTES {
            return Err(RigError::Capacity);
        }
        let mut bytes = Vec::with_capacity(total);
        for word in [0x46546c67, 2, total as u32, header.len() as u32, 0x4e4f534a] {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(&(binary_len as u32).to_le_bytes());
        bytes.extend_from_slice(b"BIN\0");
        // One sized output allocation, no per-vertex objects or intermediate BIN.
        for (i, (position, v)) in mesh.positions().iter().zip(&self.data).enumerate() {
            for x in position {
                bytes.extend_from_slice(&x.to_le_bytes());
            }
            for (lane, &joint) in v.bones.iter().enumerate() {
                // The in-memory draft keeps duplicate source lanes read-only.
                // glTF forbids a joint contributing twice to one vertex.
                if joint != UNUSED && v.bones[..lane].contains(&joint) {
                    return Err(RigError::UnsupportedWeights);
                }
                let palette = if joint == UNUSED { 0 } else { joint };
                bytes.extend_from_slice(&palette.to_le_bytes());
            }
            bytes.extend_from_slice(&v.weights);
            for uv in info.uv_sets {
                for x in uv[i] {
                    if !x.is_finite() {
                        return Err(RigError::InvalidTransform);
                    }
                    bytes.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
        for triangle in mesh.triangles() {
            for index in triangle.indices {
                bytes.extend_from_slice(&index.to_le_bytes());
            }
        }
        for inverse in inverses {
            for value in inverse.to_cols_array() {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        for triangle in mesh.triangles() {
            bytes.extend_from_slice(&triangle.source_primitive.to_le_bytes());
        }
        if bytes.len() != total {
            return Err(RigError::UnsupportedSpace);
        }
        Ok(bytes)
    }

    fn bind_nodes<'a>(
        &self,
        labels: &'a HashMap<u32, String>,
    ) -> Result<(Vec<Node<'a>>, Vec<Mat4>), RigError> {
        let count = self.rig.len();
        let mut children = vec![Vec::new(); count + 1];
        let mut world = vec![Mat4::IDENTITY; count];
        let mut inverses = vec![Mat4::IDENTITY; count];
        // Check what a float32 consumer reconstructs, including accumulated
        // parent scales and inverse bind matrix quantization. Fail closed if
        // the bind transform moves a unit basis point by more than 0.0002.
        for (i, parent) in self.rig.hierarchy() {
            let local = self.rig.local[i];
            let position = Vec3::from_array(local.translation.map(|v| v as f32));
            let scale = Vec3::from_array(local.scale.map(|v| v as f32));
            let rotation = Quat::from_array(local.rotation.map(|v| v as f32)).normalize();
            if !position.is_finite() || !scale.is_finite() || scale.to_array().contains(&0.0) {
                return Err(RigError::InvalidTransform);
            }
            let matrix = Mat4::from_scale_rotation_translation(scale, rotation, position);
            world[i] = parent.map_or(matrix, |p| world[p] * matrix);
            let inverse = DMat4::from(self.rig.inverse_reference[i]).as_mat4();
            let bind = world[i] * inverse;
            if !inverse.is_finite()
                || !bind.is_finite()
                || [Vec3::ZERO, Vec3::X, Vec3::Y, Vec3::Z]
                    .into_iter()
                    .any(|p| !bind.transform_point3(p).abs_diff_eq(p, 0.0002))
            {
                return Err(RigError::InvalidTransform);
            }
            inverses[i] = inverse;
            children[parent.unwrap_or(count)].push(i + FIRST_JOINT);
        }
        let mut nodes = Vec::with_capacity(count + FIRST_JOINT);
        nodes.push(Node::Mesh { mesh: 0, skin: 0 });
        nodes.push(Node::Skeleton {
            children: std::mem::take(&mut children[count]),
        });
        for (i, bone) in self.rig.slots().enumerate() {
            let label = labels.get(&bone.id).ok_or(RigError::MissingBone)?;
            if label.len() > 256 {
                return Err(RigError::Capacity);
            }
            let name = (!label.is_empty()
                && !label.contains(['/', '\\', ':'])
                && !label.chars().any(char::is_control))
            .then_some(label.as_str());
            nodes.push(Node::Joint {
                name,
                children: std::mem::take(&mut children[i]),
                translation: bone.reference.translation.map(|v| v as f32),
                rotation: Quat::from_array(bone.reference.rotation.map(|v| v as f32))
                    .normalize()
                    .to_array(),
                scale: bone.reference.scale.map(|v| v as f32),
                extras: Slot { slot: bone.id },
            });
        }
        Ok((nodes, inverses))
    }
}
