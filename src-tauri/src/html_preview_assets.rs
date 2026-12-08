use crate::{
    error::{AppError, AppResult},
    export::checked_relative,
    mime_for,
    workspace::{open_regular_file, regular_entry},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Map, Value};
use std::{collections::VecDeque, fs, io::Read, path::Path};

const MAX_FILES: usize = 200;
const MAX_ENTRIES: usize = 4096;
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn read_html_preview_assets(main: &Path) -> AppResult<Map<String, Value>> {
    let root = main
        .parent()
        .ok_or_else(|| AppError::new("ARTIFACT_INVALID", "HTML output has no parent"))?;
    let mut directories = VecDeque::from([root.to_owned()]);
    let mut assets = Map::new();
    let mut budget = MAX_TOTAL_BYTES;
    let mut scanned = 0;

    // Visit nearby assets first, while keeping their paths relative to the output.
    'directories: while let Some(directory) = directories.pop_front() {
        if !directory.canonicalize().is_ok_and(|path| path == directory) {
            continue;
        }
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if directory == root => return Err(error.into()),
            Err(_) => continue,
        };
        for entry in entries {
            if scanned == MAX_ENTRIES || assets.len() == MAX_FILES || budget == 0 {
                break 'directories;
            }
            scanned += 1;
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            let Ok(metadata) = path.symlink_metadata() else {
                continue;
            };
            if !regular_entry(&metadata) || path == main {
                continue;
            }
            if metadata.is_dir() {
                directories.push_back(path);
                continue;
            }
            let Some(mime) = preview_mime(&path) else {
                continue;
            };
            let limit = budget.min(MAX_FILE_BYTES);
            if metadata.len() > limit {
                continue;
            }
            let Ok(name) = checked_relative(root, &path) else {
                continue;
            };
            let Ok((file, metadata)) = open_regular_file(&root.join(&name)) else {
                continue;
            };
            if metadata.len() > limit {
                continue;
            }
            let mut data = Vec::with_capacity(metadata.len() as usize);
            if file.take(limit + 1).read_to_end(&mut data).is_err() || data.len() as u64 > limit {
                continue;
            }
            budget -= data.len() as u64;
            assets.insert(
                name,
                json!({"mimeType":mime,"dataBase64":STANDARD.encode(data)}),
            );
        }
    }
    Ok(assets)
}

fn preview_mime(path: &Path) -> Option<&'static str> {
    let mime = mime_for(path);
    matches!(
        mime,
        "text/html"
            | "text/css"
            | "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/svg+xml"
            | "font/woff"
            | "font/woff2"
    )
    .then_some(mime)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_nested_html_pages_and_their_assets_with_relative_urls() {
        let build = tempfile::tempdir().unwrap();
        let root = build.path().canonicalize().unwrap();
        let main = root.join("main.html");
        fs::write(&main, r#"<a href="chapters/part.htm">Chapter</a>"#).unwrap();
        fs::create_dir(root.join("chapters")).unwrap();
        fs::create_dir(root.join("figures")).unwrap();
        fs::create_dir(root.join("fonts")).unwrap();
        fs::write(
            root.join("chapters/part.htm"),
            r#"<img src="../figures/plot.png">"#,
        )
        .unwrap();
        fs::write(root.join("figures/plot.png"), b"image").unwrap();
        fs::write(root.join("fonts/local.woff2"), b"font").unwrap();
        fs::write(root.join("main.log"), b"build transcript").unwrap();

        let assets = read_html_preview_assets(&main).unwrap();
        assert_eq!(assets.len(), 3);
        assert_eq!(assets["chapters/part.htm"]["mimeType"], "text/html");
        assert_eq!(assets["figures/plot.png"]["mimeType"], "image/png");
        assert_eq!(
            assets["figures/plot.png"]["dataBase64"],
            STANDARD.encode(b"image")
        );
        assert_eq!(assets["fonts/local.woff2"]["mimeType"], "font/woff2");
    }

    #[test]
    fn skips_large_assets_and_caps_the_number_of_transferred_files() {
        let build = tempfile::tempdir().unwrap();
        let root = build.path().canonicalize().unwrap();
        let main = root.join("main.html");
        fs::write(&main, "<p>Example</p>").unwrap();
        let large = root.join("large.png");
        fs::File::create(&large)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        for index in 0..MAX_FILES + 1 {
            fs::write(root.join(format!("asset-{index}.png")), b"image").unwrap();
        }

        let assets = read_html_preview_assets(&main).unwrap();
        assert_eq!(assets.len(), MAX_FILES);
        assert!(!assets.contains_key("main.html"));
        assert!(!assets.contains_key("large.png"));
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn skips_linked_assets() {
        let build = tempfile::tempdir().unwrap();
        let root = build.path().canonicalize().unwrap();
        let external = tempfile::tempdir().unwrap();
        let main = root.join("main.html");
        fs::write(&main, "<p>Example</p>").unwrap();
        let external_image = external.path().join("image.png");
        fs::write(&external_image, b"not part of this build").unwrap();
        let link = build.path().join("linked-directory");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&external_image, root.join("linked.png")).unwrap();
            std::os::unix::fs::symlink(external.path(), &link).unwrap();
        }
        #[cfg(windows)]
        {
            let junction = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(external.path())
                .output()
                .unwrap();
            assert!(
                junction.status.success(),
                "Could not create fixture junction: {}",
                String::from_utf8_lossy(&junction.stderr)
            );
        }

        assert!(read_html_preview_assets(&main).unwrap().is_empty());
    }
}
