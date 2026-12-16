// Synthetic, opt-in cost probe. Keep fixture sizes, sample times and checksums
// identical across builds. Wall-clock measurements are diagnostic only.
use soulforge_scene::{
    BoneMapping, BoneSlot, BoneTrack, LocalPose, MotionClip, MotionKey, MotionScratch,
    RetargetPlan, Rig, RootPolicy, RootTrack, SkinDraft, SkinVertex, TrackCoverage, VertexSpace,
};
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

const BONES: u32 = 512;
const VERTICES: u32 = 100_000;
const KEYS: u32 = 32;
const FRAMES: usize = 160;
const WARMUP: usize = 16;

fn local(slot: u32, time: f64) -> LocalPose {
    let angle = (time * 2.0 + slot as f64 * 0.03).sin() * time * 0.12;
    LocalPose {
        translation: [0.01, 0.02, -0.01],
        rotation: [0.0, angle.sin(), 0.0, angle.cos()],
        ..LocalPose::IDENTITY
    }
}

fn rig(revision: &str) -> Arc<Rig> {
    let slots = (0..BONES)
        .map(|id| BoneSlot {
            id,
            parent: id.checked_sub(1).map(|v| v / 2),
            reference: local(id, 0.0),
        })
        .collect();
    Arc::new(Rig::new(revision.into(), slots).unwrap())
}

fn report(name: &str, times: &mut [u128]) {
    times.sort_unstable();
    let percentile = |p: usize| times[(p * times.len()).div_ceil(100) - 1] as f64 / 1e6;
    println!(
        "{name} p50={:.4}ms p95={:.4}ms",
        percentile(50),
        percentile(95)
    );
}

fn main() {
    let source = rig("source");
    let target = rig("target");
    let tracks = (0..BONES)
        .map(|bone| BoneTrack {
            bone,
            keys: (0..KEYS)
                .map(|i| {
                    let time = f64::from(i) / f64::from(KEYS - 1);
                    MotionKey {
                        time,
                        local: local(bone, time),
                    }
                })
                .collect(),
        })
        .collect();
    let clip = MotionClip::new(
        &source,
        "clip".into(),
        1.0,
        tracks,
        TrackCoverage::MissingUsesRest,
        RootTrack::Unknown,
    )
    .unwrap();
    let mappings = (0..BONES)
        .map(|slot| BoneMapping {
            source: slot,
            target: slot,
            axes: LocalPose::IDENTITY.rotation,
            translation_scale: None,
        })
        .collect();
    let plan =
        RetargetPlan::new(source, Arc::clone(&target), mappings, RootPolicy::InPlace).unwrap();
    let vertices = (0..VERTICES)
        .map(|slot| SkinVertex {
            slot,
            position: [
                f64::from(slot % 400) / 200.0 - 1.0,
                f64::from(slot / 400) / 125.0 - 1.0,
                0.1,
            ],
            space: VertexSpace::BindModel,
            bones: std::array::from_fn(|i| Some((slot / 8 + i as u32) % BONES)),
            weights: [100, 80, 50, 25],
        })
        .collect();
    let draft = SkinDraft::new("synthetic".into(), target, vertices).unwrap();
    let mut scratch = MotionScratch::default();
    let mut output = Vec::new();
    let mut sampling = [0; FRAMES];
    let mut skinning = [0; FRAMES];
    let mut check = 0_u64;
    for index in 0..FRAMES + WARMUP {
        let time = (index % 120) as f64 / 119.0;
        let start = Instant::now();
        let sample = plan.sample_with_scratch(&clip, time, &mut scratch).unwrap();
        let sampled = start.elapsed().as_nanos();
        let start = Instant::now();
        draft.deform_into(&sample.target, &mut output).unwrap();
        let elapsed = start.elapsed().as_nanos();
        black_box(&output);
        if index >= WARMUP {
            sampling[index - WARMUP] = sampled;
            skinning[index - WARMUP] = elapsed;
            for (slot, position) in output.iter().step_by(997) {
                check = check.rotate_left(5) ^ u64::from(*slot);
                for axis in position {
                    check = check.wrapping_mul(16777619) ^ axis.to_bits();
                }
            }
        }
    }
    println!("bones={BONES} keys={KEYS} vertices={VERTICES} frames={FRAMES} checksum={check:016x}");
    report("retarget", &mut sampling);
    report("skin", &mut skinning);
}
