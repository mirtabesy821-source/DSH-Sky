//! Per-interaction DSP and screen change metrics. No allocator, imports, clocks,
//! filesystem, device handles, network or persistent state outside this instance.
#![no_std]
use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! { core::arch::wasm32::unreachable() }

const SAMPLES: usize = 512; // 32 ms of 16 kHz mono
const GRID: usize = 64;
static mut AUDIO: [i16; SAMPLES] = [0; SAMPLES];
static mut RGBA: [u8; 1280 * 1280 * 4] = [0; 1280 * 1280 * 4];
static mut PREVIOUS: [u8; GRID * GRID] = [0; GRID * GRID];
static mut FIRST: bool = true;
static mut NOISE: u32 = 110;
static mut RISE: u32 = 0;
static mut SILENT: u32 = 0;
static mut ACTIVE: bool = false;

#[no_mangle]
pub extern "C" fn audio_ptr() -> *mut i16 { core::ptr::addr_of_mut!(AUDIO).cast() }
#[no_mangle]
pub extern "C" fn rgba_ptr() -> *mut u8 { core::ptr::addr_of_mut!(RGBA).cast() }

// Return 1 on voice onset and 2 after a pause. Require sustained energy
// in multiple subwindows so isolated clicks do not interrupt playback.
#[no_mangle]
pub extern "C" fn detect(speaking: u32) -> u32 {
    let mut magnitude: u32 = 0;
    let mut bins = 0;
    unsafe {
        let threshold = (NOISE * 3).clamp(300, 1800).max(if speaking > 0 {790} else {0});
        for i in 0..8 {
            let mut energy: u32 = 0;
            for j in 0..64 {
                energy += AUDIO[i * 64 + j].unsigned_abs() as u32;
            }
            magnitude += energy;
            if energy > threshold * 64 { bins += 1; }
        }
        let loud = bins >= 4;
        if !ACTIVE {
            if !loud && speaking == 0 {
                NOISE = (NOISE * 31 + (magnitude / 512).min(600)) / 32;
            }
            RISE = if loud { RISE + 1 } else { 0 };
            if RISE >= (if speaking > 0 {4} else {3}) {
                ACTIVE = true;
                SILENT = 0;
                RISE = 0;
                return 1;
            }
        } else {
            SILENT = if loud {0} else {SILENT + 1};
            if SILENT >= 14 {
                ACTIVE = false;
                return 2;
            }
        }
    }
    0
}

// Compare a normalized grid against the last accepted window frame. Return
// basis points of visibly different samples, independent of window dimensions.
#[no_mangle]
pub extern "C" fn motion(w: usize, h: usize) -> i32 {
    if w == 0 || h == 0 || w > 1280 || h > 1280 { return -1; }
    let mut changed = 0;
    unsafe {
        for y in 0..GRID {
            let row = (2*y + 1) * h / (2*GRID);
            for x in 0..GRID {
                let col = (2*x + 1) * w / (2*GRID);
                let i = (row * w + col) * 4;
                let lum = ((77*RGBA[i] as u32 + 150*RGBA[i+1] as u32 + 29*RGBA[i+2] as u32) >> 8) as u8;
                let j = y * GRID + x;
                if lum.abs_diff(PREVIOUS[j]) >= 24 { changed += 1; }
                PREVIOUS[j] = lum;
            }
        }
        if FIRST { FIRST = false; return 0; }
    }
    (changed * 10000 / (GRID * GRID)) as i32
}
