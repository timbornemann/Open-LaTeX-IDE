//! Explicit local integration harness for the real Tauri updater download and signature path.
//! It is never registered as an application command or included in the installer.

use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::mpsc,
    time::Duration,
};
use tauri_plugin_updater::{Error, UpdaterExt};

fn main() {
    assert_eq!(std::env::var("OLI_UPDATER_TEST").as_deref(), Ok("1"));
    let public_key = std::env::var("OLI_TEST_PUBKEY").expect("test public key");
    let signature = std::env::var("OLI_TEST_SIGNATURE").expect("test signature");
    let original = b"isolated updater package bytes";
    let listener = TcpListener::bind("127.0.0.1:0").expect("loopback listener");
    let address = listener.local_addr().expect("loopback address");
    let manifest = |version: &str| {
        serde_json::json!({
            "version": version,
            "platforms": {
                "windows-x86_64": {
                    "url": format!("http://{address}/windows-update.bin"),
                    "signature": signature,
                },
                "linux-x86_64": {
                    "url": format!("http://{address}/linux-update.bin"),
                    "signature": signature,
                }
            }
        })
        .to_string()
    };
    let signed_version = "0.1.1";
    let relabeled_version = "0.1.2";
    let metadata = manifest(signed_version);
    let relabeled_metadata = manifest(relabeled_version);
    let (requests, received) = mpsc::channel();
    std::thread::spawn(move || {
        for index in 0..6 {
            let (mut stream, _) = listener.accept().expect("updater request");
            stream
                .set_read_timeout(Some(Duration::from_secs(15)))
                .expect("read timeout");
            let mut headers = Vec::new();
            let mut buffer = [0u8; 1024];
            while !headers.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).expect("read request");
                if count == 0 || headers.len() > 8192 {
                    break;
                }
                headers.extend_from_slice(&buffer[..count]);
            }
            let request = String::from_utf8(headers).expect("request headers are UTF-8");
            requests.send(request.clone()).expect("record request");
            let (body, mime): (&[u8], &str) = if request.starts_with("GET /latest.json ") {
                let response = if index == 4 {
                    &relabeled_metadata
                } else {
                    &metadata
                };
                (response.as_bytes(), "application/json")
            } else if index == 3 {
                (
                    b"tampered updater package bytes",
                    "application/octet-stream",
                )
            } else {
                (original, "application/octet-stream")
            };
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: {mime}\r\nConnection: close\r\n\r\n", body.len()).expect("response headers");
            stream.write_all(body).expect("response body");
        }
    });
    let mut context = tauri::generate_context!();
    context.package_info_mut().version = "0.1.0".parse().expect("test installed version");
    context.config_mut().plugins.0.insert(
        "updater".into(),
        serde_json::json!({
            "pubkey": public_key,
            "requireSignedVersion": true,
            "dangerousInsecureTransportProtocol": true
        }),
    );
    tauri::Builder::default()
        .plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(public_key)
                .build(),
        )
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let endpoint = tauri::Url::parse(&format!("http://{address}/latest.json")).unwrap();
                let outcome = async {
                    let updater = handle
                        .updater_builder()
                        .endpoints(vec![endpoint])?
                        .build()?;
                    let update = updater
                        .check()
                        .await?
                        .ok_or(Error::Network("missing test update".into()))?;
                    let valid = update.download(|_, _| {}, || {}).await?;
                    if valid != original {
                        return Err(Error::Network("signed original changed".into()));
                    }
                    let update = updater
                        .check()
                        .await?
                        .ok_or(Error::Network("missing second test update".into()))?;
                    match update.download(|_, _| {}, || {}).await {
                        Err(Error::Minisign(_)) => {}
                        Err(error) => return Err(error),
                        Ok(_) => return Err(Error::Network("tampered artifact accepted".into())),
                    }
                    let update = updater
                        .check()
                        .await?
                        .ok_or(Error::Network("missing relabeled test update".into()))?;
                    match update.download(|_, _| {}, || {}).await {
                        Err(Error::SignedVersionMismatch { signed, announced })
                            if signed == signed_version && announced == relabeled_version =>
                        {
                            Ok(())
                        }
                        Err(error) => Err(error),
                        Ok(_) => Err(Error::Network("relabeled artifact accepted".into())),
                    }
                }
                .await;
                let asset_request = if cfg!(target_os = "linux") {
                    "GET /linux-update.bin "
                } else {
                    "GET /windows-update.bin "
                };
                let requests_safe = (0..6u32).all(|index| {
                    received.recv_timeout(Duration::from_secs(15)).is_ok_and(|request| {
                        request.starts_with(if index.is_multiple_of(2) {
                            "GET /latest.json "
                        } else {
                            asset_request
                        }) && !request.contains(".tex")
                            && !request.contains("workspace")
                            && !request.contains("PRIVATE_DOCUMENT_SENTINEL")
                    })
                });
                if outcome.is_ok() && requests_safe {
                    println!("REAL_UPDATER_VALID_DOWNLOAD; REAL_UPDATER_SIGNATURE_REJECTED; REQUESTS_CONTENT_FREE; REAL_UPDATER_VERSION_MISMATCH_REJECTED");
                    handle.exit(0);
                } else {
                    eprintln!(
                        "updater integration failed: {outcome:?}; requests_safe={requests_safe}"
                    );
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .run(context)
        .expect("updater harness runtime");
}
