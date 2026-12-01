mod keys;
mod protocol;

use enigo::{Axis, Button, Coordinate, Direction, Enigo, Keyboard, Mouse, Settings};
use protocol::{read_command, write_hello, write_rect, write_state, Command};
use std::io::{self, BufWriter, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use turbojpeg::{Compressor, Image, PixelFormat, Subsamp};
use xcap::Monitor;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use xcap::{OutputSize, VideoRecorderOptions};

const TILE: usize = 64;
const MENU_BAND: usize = 48;
const MENU_ONLY_INTERVAL: Duration = Duration::from_secs(5);
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const RECORDER_REFRESH: Duration = Duration::from_secs(30);
const EXIT_NO_PERMISSION: i32 = 3;

struct Tiles {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    only_menu: bool,
}

fn dirty_tiles(prev: &[u8], cur: &[u8], w: usize, h: usize) -> Option<Tiles> {
    let (mut x0, mut y0, mut x1, mut y1) = (usize::MAX, usize::MAX, 0, 0);
    let mut only_menu = true;
    let mut ty = 0;
    while ty < h {
        let th = TILE.min(h - ty);
        let mut tx = 0;
        while tx < w {
            let tw = TILE.min(w - tx);
            let dirty = (0..th).any(|row| {
                let offset = ((ty + row) * w + tx) * 4;
                prev[offset..offset + tw * 4] != cur[offset..offset + tw * 4]
            });
            if dirty {
                x0 = x0.min(tx);
                y0 = y0.min(ty);
                x1 = x1.max(tx + tw);
                y1 = y1.max(ty + th);
                if ty >= MENU_BAND {
                    only_menu = false;
                }
            }
            tx += TILE;
        }
        ty += TILE;
    }
    if x1 == 0 {
        None
    } else {
        Some(Tiles { x0, y0, x1, y1, only_menu })
    }
}

fn encode(
    compressor: &mut Compressor,
    frame: &[u8],
    width: usize,
    rect: (usize, usize, usize, usize),
) -> Option<Vec<u8>> {
    let (x, y, w, h) = rect;
    let mut pixels = Vec::with_capacity(w * h * 4);
    for row in y..y + h {
        let offset = (row * width + x) * 4;
        pixels.extend_from_slice(&frame[offset..offset + w * 4]);
    }
    let image = Image { pixels: pixels.as_slice(), width: w, pitch: w * 4, height: h, format: PixelFormat::RGBA };
    compressor.compress_to_vec(image).ok()
}

fn apply(enigo: &mut Option<Enigo>, origin: (i32, i32), held: &mut u8, command: Command) {
    let Some(enigo) = enigo.as_mut() else { return };
    match command {
        Command::Pointer { x, y, buttons } => {
            let _ = enigo.move_mouse(origin.0 + x as i32, origin.1 + y as i32, Coordinate::Abs);
            for (bit, button) in [(1u8, Button::Left), (2, Button::Middle), (4, Button::Right)] {
                let now = buttons & bit != 0;
                let before = *held & bit != 0;
                if now != before {
                    let direction = if now { Direction::Press } else { Direction::Release };
                    let _ = enigo.button(button, direction);
                }
            }
            if buttons & 8 != 0 && *held & 8 == 0 {
                let _ = enigo.scroll(-1, Axis::Vertical);
            }
            if buttons & 16 != 0 && *held & 16 == 0 {
                let _ = enigo.scroll(1, Axis::Vertical);
            }
            *held = buttons;
        }
        Command::Key { keysym, down } => {
            if let Some(key) = keys::key_for_keysym(keysym) {
                let direction = if down { Direction::Press } else { Direction::Release };
                let _ = enigo.key(key, direction);
            }
        }
        Command::Quality { .. } | Command::Refresh => {}
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn open_recorder(
    monitor: &Monitor,
) -> xcap::XCapResult<(xcap::VideoRecorder, mpsc::Receiver<xcap::Frame>)> {
    monitor.video_recorder_with_options(VideoRecorderOptions {
        fps: 30,
        region: None,
        captures_cursor: true,
        excludes_own_windows: true,
        output_size: OutputSize::Logical,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn open_recorder(
    monitor: &Monitor,
) -> xcap::XCapResult<(xcap::VideoRecorder, mpsc::Receiver<xcap::Frame>)> {
    monitor.video_recorder()
}

fn main() {
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());

    let monitors = match Monitor::all() {
        Ok(monitors) => monitors,
        Err(_) => {
            let _ = write_state(&mut out, "no-permission", "the screen cannot be listed");
            std::process::exit(EXIT_NO_PERMISSION);
        }
    };
    let Some(monitor) = monitors
        .iter()
        .find(|monitor| monitor.is_primary().unwrap_or(false))
        .or_else(|| monitors.first())
    else {
        let _ = write_state(&mut out, "stopped", "no display");
        std::process::exit(1);
    };
    let origin = (monitor.x().unwrap_or(0), monitor.y().unwrap_or(0));

    let (commands_tx, commands_rx) = mpsc::channel::<Command>();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        while let Ok(Some(command)) = read_command(&mut stdin) {
            if commands_tx.send(command).is_err() {
                return;
            }
        }
        std::process::exit(0);
    });

    let mut enigo = match Enigo::new(&Settings::default()) {
        Ok(enigo) => Some(enigo),
        Err(_) if cfg!(target_os = "macos") => {
            let _ = write_state(&mut out, "no-permission", "input control is not allowed");
            std::process::exit(EXIT_NO_PERMISSION);
        }
        Err(_) => {
            let _ = write_state(&mut out, "view-only", "this desktop does not accept remote input");
            None
        }
    };
    let mut compressor = Compressor::new().expect("jpeg encoder");
    let _ = compressor.set_subsamp(Subsamp::Sub2x2);
    let _ = compressor.set_quality(70);
    let mut min_interval = Duration::from_millis(1000 / 15);
    let mut held: u8 = 0;

    let mut prev: Vec<u8> = Vec::new();
    let (mut width, mut height) = (0usize, 0usize);
    let mut announced = false;
    let mut force_full = true;
    let mut last_sent = Instant::now() - Duration::from_secs(60);
    let mut last_menu_sent = Instant::now() - Duration::from_secs(60);
    let started = Instant::now();

    'recorders: loop {
        let Ok((recorder, frames)) = open_recorder(monitor) else {
            let _ = write_state(&mut out, "no-permission", "screen recording is not allowed");
            std::process::exit(EXIT_NO_PERMISSION);
        };
        if recorder.start().is_err() {
            let _ = write_state(&mut out, "no-permission", "screen recording is not allowed");
            std::process::exit(EXIT_NO_PERMISSION);
        }
        let recorder_started = Instant::now();
        loop {
            while let Ok(command) = commands_rx.try_recv() {
                match command {
                    Command::Quality { quality: q, fps } => {
                        min_interval = Duration::from_millis(1000 / u64::from(fps.clamp(1, 30)));
                        let _ = compressor.set_quality(i32::from(q.clamp(10, 95)));
                    }
                    Command::Refresh => force_full = true,
                    other => apply(&mut enigo, origin, &mut held, other),
                }
            }
            if recorder_started.elapsed() > RECORDER_REFRESH {
                let _ = recorder.stop();
                continue 'recorders;
            }
            let Ok(frame) = frames.recv_timeout(Duration::from_millis(20)) else {
                if !announced && started.elapsed() > FIRST_FRAME_TIMEOUT {
                    let _ = write_state(&mut out, "no-permission", "no frames arrived");
                    std::process::exit(EXIT_NO_PERMISSION);
                }
                continue;
            };
            let (fw, fh) = (frame.width as usize, frame.height as usize);
            if !announced {
                if write_hello(&mut out, fw as u32, fh as u32).is_err() {
                    return;
                }
                announced = true;
                width = fw;
                height = fh;
            }
            if fw != width || fh != height {
                let _ = write_state(&mut out, "stopped", "the screen size changed");
                std::process::exit(0);
            }
            if last_sent.elapsed() < min_interval {
                continue;
            }
            let rect = if force_full || prev.len() != frame.raw.len() {
                Some((0, 0, width, height, false))
            } else {
                dirty_tiles(&prev, &frame.raw, width, height)
                    .map(|t| (t.x0, t.y0, t.x1 - t.x0, t.y1 - t.y0, t.only_menu))
            };
            let Some((x, y, w, h, only_menu)) = rect else { continue };
            if only_menu && last_menu_sent.elapsed() < MENU_ONLY_INTERVAL {
                continue;
            }
            let Some(jpeg) = encode(&mut compressor, &frame.raw, width, (x, y, w, h)) else {
                continue;
            };
            if write_rect(&mut out, x as u32, y as u32, w as u32, h as u32, &jpeg).is_err() {
                return;
            }
            let _ = out.flush();
            if only_menu {
                last_menu_sent = Instant::now();
            }
            prev = frame.raw;
            force_full = false;
            last_sent = Instant::now();
        }
    }
}
