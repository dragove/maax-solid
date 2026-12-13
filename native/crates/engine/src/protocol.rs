use std::{
    io::{Read, Write},
    path::PathBuf,
};

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

const MAX_FRAME: usize = 64 * 1024 * 1024;
pub const MAX_PNG: usize = 16 * 1024 * 1024;

/// A MaaCore callback. The complete decoded payload includes what, details and task ids.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Event {
    pub id: String,
    pub msg: i32,
    pub details: Value,
}

#[derive(Serialize, Deserialize)]
pub enum Request {
    Init {
        root: PathBuf,
        user_dir: PathBuf,
        client_type: String,
    },
    Connect {
        id: String,
        adb: String,
        address: String,
        config: String,
        touch: String,
    },
    Start {
        id: String,
        tasks: Vec<(String, Value)>,
    },
    Stop(String),
    Capture(String),
    Disconnect(String),
    Drain,
    Shutdown,
}

#[derive(Debug, Serialize, Deserialize)]
pub enum Reply {
    Ready,
    Tasks(Vec<i32>),
    Events(Vec<Event>),
    // A separate binary frame avoids turning a 16 MiB PNG into millions of JSON numbers.
    Png(#[serde(skip)] Vec<u8>),
    Error(String),
}

pub fn write_frame(writer: &mut impl Write, bytes: &[u8]) -> Result<()> {
    ensure!(bytes.len() <= MAX_FRAME, "host frame too large");
    writer.write_all(&(bytes.len() as u32).to_le_bytes())?;
    writer.write_all(bytes)?;
    Ok(())
}

pub fn read_frame(reader: &mut impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut length = [0; 4];
    reader.read_exact(&mut length)?;
    let len = u32::from_le_bytes(length) as usize;
    ensure!(len <= limit, "host frame too large");
    let mut data = vec![0; len];
    reader.read_exact(&mut data)?;
    Ok(data)
}

pub fn read_json<T: DeserializeOwned>(reader: &mut impl Read) -> Result<T> {
    Ok(serde_json::from_slice(&read_frame(reader, MAX_FRAME)?)?)
}

pub fn write_json(writer: &mut impl Write, value: &impl Serialize) -> Result<()> {
    write_frame(writer, &serde_json::to_vec(value)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_and_truncated_frames() {
        assert!(read_json::<Reply>(&mut &u32::MAX.to_le_bytes()[..]).is_err());
        assert!(read_frame(&mut &b"\x03\0\0\0ab"[..], MAX_PNG).is_err());
    }
}
