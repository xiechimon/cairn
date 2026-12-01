use std::io::{self, Read, Write};

pub const HELLO: u8 = 0x01;
pub const RECT: u8 = 0x02;
pub const STATE: u8 = 0x03;
pub const POINTER: u8 = 0x81;
pub const KEY: u8 = 0x82;
pub const QUALITY: u8 = 0x83;
pub const REFRESH: u8 = 0x84;

const MAX_INBOUND: usize = 64 * 1024;

pub enum Command {
    Pointer { x: u16, y: u16, buttons: u8 },
    Key { keysym: u32, down: bool },
    Quality { quality: u8, fps: u8 },
    Refresh,
}

pub fn write_frame(out: &mut impl Write, kind: u8, payload: &[u8]) -> io::Result<()> {
    let mut header = [0u8; 5];
    header[0] = kind;
    header[1..].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    out.write_all(&header)?;
    out.write_all(payload)?;
    out.flush()
}

pub fn write_hello(out: &mut impl Write, width: u32, height: u32) -> io::Result<()> {
    let body = format!("{{\"width\":{width},\"height\":{height}}}");
    write_frame(out, HELLO, body.as_bytes())
}

pub fn write_state(out: &mut impl Write, state: &str, detail: &str) -> io::Result<()> {
    let body = format!("{{\"state\":\"{state}\",\"detail\":\"{detail}\"}}");
    write_frame(out, STATE, body.as_bytes())
}

pub fn write_rect(
    out: &mut impl Write,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    jpeg: &[u8],
) -> io::Result<()> {
    let mut payload = Vec::with_capacity(8 + jpeg.len());
    for value in [x, y, width, height] {
        payload.extend_from_slice(&(value as u16).to_be_bytes());
    }
    payload.extend_from_slice(jpeg);
    write_frame(out, RECT, &payload)
}

pub fn read_command(input: &mut impl Read) -> io::Result<Option<Command>> {
    let mut header = [0u8; 5];
    match input.read_exact(&mut header) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if length > MAX_INBOUND {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "command too large"));
    }
    let mut payload = vec![0u8; length];
    input.read_exact(&mut payload)?;
    let command = match (header[0], payload.len()) {
        (POINTER, 5) => Command::Pointer {
            x: u16::from_be_bytes([payload[0], payload[1]]),
            y: u16::from_be_bytes([payload[2], payload[3]]),
            buttons: payload[4],
        },
        (KEY, 5) => Command::Key {
            keysym: u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]),
            down: payload[4] != 0,
        },
        (QUALITY, 2) => Command::Quality { quality: payload[0], fps: payload[1] },
        (REFRESH, 0) => Command::Refresh,
        _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "unknown command")),
    };
    Ok(Some(command))
}
