use std::sync::mpsc::SyncSender;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, ErrorKind, FromSample, SampleFormat, SizedSample, Stream, StreamConfig};
use serde_json::{json, Value};

use crate::Failure;

pub enum Heard {
    /// One channel.
    Sound(Vec<f32>),
    /// Unplugged, or taken away.
    Lost,
    /// Not from the microphone: the app wants the last words now.
    Finish,
}

fn id(device: &Device) -> Option<String> {
    Some(device.id().ok()?.to_string())
}

pub fn list() -> Vec<Value> {
    let host = cpal::default_host();
    let standard = host.default_input_device().as_ref().and_then(id);
    let devices = host.input_devices().into_iter().flatten();
    devices
        .filter_map(|d| {
            let id = id(&d)?;
            let name = d.description().ok()?.name().to_owned();
            Some(json!({ "standard": Some(&id) == standard.as_ref(), "id": id, "name": name }))
        })
        .collect()
}

fn failed(e: cpal::Error) -> Failure {
    match e.kind() {
        ErrorKind::PermissionDenied if cfg!(windows) => Failure(
            "permission",
            "MeatFirewall may not use the microphone. Allow it in Settings, under Privacy & security, Microphone."
                .into(),
        ),
        ErrorKind::PermissionDenied => Failure(
            "permission",
            "MeatFirewall may not use the microphone. Allow it in the system's privacy settings.".into(),
        ),
        _ => Failure("microphone", format!("The microphone could not be opened: {e}")),
    }
}

/// The stream must be kept: dropping it closes the microphone.
pub fn open(wanted: Option<&str>, send: SyncSender<Heard>) -> Result<(Stream, u32), Failure> {
    let host = cpal::default_host();
    let chosen = wanted.and_then(|w| host.input_devices().ok()?.find(|d| id(d).as_deref() == Some(w)));
    let device = chosen
        .or_else(|| host.default_input_device())
        .ok_or_else(|| Failure("microphone", "No microphone was found.".into()))?;
    let natural = device.default_input_config().map_err(failed)?;
    let (rate, config) = (natural.sample_rate(), natural.config());
    let stream = match natural.sample_format() {
        SampleFormat::F32 => start::<f32>(&device, config, send),
        SampleFormat::I16 => start::<i16>(&device, config, send),
        SampleFormat::I32 => start::<i32>(&device, config, send),
        SampleFormat::U8 => start::<u8>(&device, config, send),
        SampleFormat::U16 => start::<u16>(&device, config, send),
        SampleFormat::F64 => start::<f64>(&device, config, send),
        other => {
            return Err(Failure(
                "microphone",
                format!("The microphone uses a sound format that is not supported: {other}."),
            ))
        }
    }
    .map_err(failed)?;
    stream.play().map_err(failed)?;
    Ok((stream, rate))
}

fn start<T: SizedSample>(device: &Device, config: StreamConfig, send: SyncSender<Heard>) -> Result<Stream, cpal::Error>
where
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels).max(1);
    let lost = send.clone();
    device.build_input_stream(
        config,
        move |data: &[T], _: &_| {
            let mixed = data
                .chunks_exact(channels)
                .map(|f| f.iter().map(|s| f32::from_sample_(*s)).sum::<f32>() / channels as f32);
            // Full means the model is far behind; the sound callback must not wait for it.
            let _ = send.try_send(Heard::Sound(mixed.collect()));
        },
        move |e| {
            if matches!(e.kind(), ErrorKind::DeviceNotAvailable | ErrorKind::StreamInvalidated) {
                let _ = lost.try_send(Heard::Lost);
            }
        },
        None,
    )
}
