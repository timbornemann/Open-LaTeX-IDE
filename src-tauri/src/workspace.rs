use crate::error::{AppError, AppResult};
use crate::figure_image::{self, FigureImage, FigureImageSource};
use crate::main_document::MainDocumentDiscovery;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};

pub const MAX_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;
const COPY_STAGING_PREFIX: &str = ".oli-tmp-copy-";
type TreeCache = HashMap<PathBuf, (u64, Arc<Vec<TreeEntry>>)>;

#[derive(Debug)]
struct MainDocumentCache {
    revision: u64,
    output: Option<String>,
    discovery: Arc<MainDocumentDiscovery>,
}

pub fn read_bounded(path: &Path, limit: usize) -> AppResult<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                AppError::new("FILE_NOT_FOUND", path.display().to_string())
            } else {
                error.into()
            }
        })?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            format!("{} exceeds {} bytes", path.display(), limit),
        ));
    }
    Ok(bytes)
}

#[derive(Debug)]
struct WorkspaceRevision {
    value: u64,
    retired: bool,
}

#[derive(Debug)]
pub struct Workspace {
    pub id: String,
    pub root: PathBuf,
    revision: Mutex<WorkspaceRevision>,
    write_lock: Mutex<()>,
    tree_cache: Mutex<TreeCache>,
    main_documents: Mutex<Option<MainDocumentCache>>,
}

impl Workspace {
    pub fn revision(&self) -> u64 {
        self.revision.lock().unwrap().value
    }
    pub(crate) fn accepts_revision(&self, expected: u64) -> bool {
        let revision = self.revision.lock().unwrap();
        !revision.retired && revision.value == expected
    }
    pub(crate) fn retire(&self) -> u64 {
        let mut revision = self.revision.lock().unwrap();
        if !revision.retired {
            revision.value += 1;
            revision.retired = true;
        }
        revision.value
    }
    fn changed(&self) -> u64 {
        let mut revision = self.revision.lock().unwrap();
        if !revision.retired {
            revision.value += 1;
        }
        revision.value
    }
    pub fn external_changed(&self) -> u64 {
        self.changed()
    }

    pub(crate) fn prepare_figure_image(&self, source: FigureImageSource) -> AppResult<FigureImage> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        if self.revision.lock().unwrap().retired {
            return Err(AppError::new("WORKSPACE_NOT_OPEN", &self.id));
        }
        let (path, imported) = figure_image::prepare(&self.root, source)?;
        let workspace_revision = if imported {
            self.changed()
        } else {
            self.revision()
        };
        Ok(FigureImage {
            path,
            workspace_revision,
            imported,
        })
    }

    pub(crate) fn main_documents(&self, output: Option<&str>) -> Arc<MainDocumentDiscovery> {
        let revision = self.revision();
        if let Ok(cache) = self.main_documents.lock() {
            if let Some(cached) = cache
                .as_ref()
                .filter(|cached| cached.revision == revision && cached.output.as_deref() == output)
            {
                return cached.discovery.clone();
            }
        }
        let discovery = Arc::new(MainDocumentDiscovery::scan(self, output));
        if let Ok(mut cache) = self.main_documents.lock() {
            if self.revision() == revision {
                *cache = Some(MainDocumentCache {
                    revision,
                    output: output.map(str::to_owned),
                    discovery: discovery.clone(),
                });
            }
        }
        discovery
    }

    pub fn resolve(&self, relative: &str) -> AppResult<PathBuf> {
        if relative.is_empty() || relative.contains('\0') || relative.contains('\\') {
            return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", relative));
        }
        let path = Path::new(relative);
        if path.is_absolute()
            || path
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
            || path.components().any(|c| match c {
                Component::Normal(name) => invalid_windows_name(&name.to_string_lossy()),
                _ => true,
            })
        {
            return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", relative));
        }
        let joined = self.root.join(path);
        let mut ancestor = joined.as_path();
        while !ancestor.exists() {
            ancestor = ancestor
                .parent()
                .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", relative))?;
        }
        let canonical = ancestor.canonicalize()?;
        if !path_contains(&self.root, &canonical) {
            return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", relative));
        }
        if joined.exists() {
            let actual = joined.canonicalize()?;
            if !path_contains(&self.root, &actual) {
                return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", relative));
            }
            Ok(joined)
        } else {
            Ok(joined)
        }
    }

    pub fn read(&self, path: &str) -> AppResult<Document> {
        let bytes = read_bounded(&self.resolve(path)?, MAX_DOCUMENT_BYTES)?;
        let content = String::from_utf8(bytes.clone())
            .map_err(|e| AppError::new("NOT_TEXT", e.to_string()))?;
        Ok(Document {
            path: path.into(),
            content,
            revision: fingerprint(&bytes),
            workspace_revision: self.revision(),
        })
    }

    pub fn save(
        &self,
        path: &str,
        content: &str,
        expected_revision: &str,
    ) -> AppResult<SaveResult> {
        if content.len() > MAX_DOCUMENT_BYTES {
            return Err(AppError::new("FILE_TOO_LARGE", "document exceeds 4 MiB"));
        }
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let target = self.resolve(path)?;
        let old = read_bounded(&target, MAX_DOCUMENT_BYTES)?;
        let actual = fingerprint(&old);
        if actual != expected_revision {
            let disk_content = String::from_utf8_lossy(&old).into_owned();
            return Err(AppError::new(
                "EXTERNAL_CHANGE",
                serde_json::json!({"diskContent":disk_content,"diskRevision":actual}).to_string(),
            ));
        }
        atomic_write(&target, content.as_bytes())?;
        Ok(SaveResult {
            path: path.into(),
            revision: fingerprint(content.as_bytes()),
            workspace_revision: self.changed(),
        })
    }

    pub fn create(&self, path: &str, kind: EntryKind, content: Option<&str>) -> AppResult<u64> {
        if content.is_some_and(|text| text.len() > MAX_DOCUMENT_BYTES) {
            return Err(AppError::new("FILE_TOO_LARGE", "document exceeds 4 MiB"));
        }
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let target = self.resolve(path)?;
        if target.exists() {
            return Err(AppError::new("ALREADY_EXISTS", path));
        }
        let parent = target
            .parent()
            .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", path))?;
        if !parent.is_dir() {
            return Err(AppError::new("NOT_DIRECTORY", parent.display().to_string()));
        }
        match kind {
            EntryKind::File => atomic_create(&target, content.unwrap_or("").as_bytes())?,
            EntryKind::Directory => fs::create_dir(&target)?,
        }
        Ok(self.changed())
    }

    pub fn delete(&self, path: &str, expected_revision: Option<&str>) -> AppResult<u64> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let target = self.resolve(path)?;
        if target == self.root {
            return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", "workspace root"));
        }
        if let Some(expected) = expected_revision {
            let actual = fingerprint(&fs::read(&target)?);
            if expected != actual {
                return Err(AppError::new("EXTERNAL_CHANGE", actual));
            }
        }
        let file_type = fs::symlink_metadata(&target)?.file_type();
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            if file_type.is_symlink_dir() {
                fs::remove_dir(&target)?;
                return Ok(self.changed());
            }
        }
        if file_type.is_dir() {
            fs::remove_dir_all(&target)?;
        } else {
            fs::remove_file(&target)?;
        }
        Ok(self.changed())
    }

    pub fn move_entry(&self, from: &str, to: &str) -> AppResult<u64> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let (source, target) = self.move_paths(from, to)?;
        rename_move(&source, &target, to)?;
        Ok(self.changed())
    }

    pub(crate) fn validate_move(&self, from: &str, to: &str) -> AppResult<()> {
        self.move_paths(from, to).map(|_| ())
    }

    fn move_paths(&self, from: &str, to: &str) -> AppResult<(PathBuf, PathBuf)> {
        let (source, metadata) = self.checked_regular_entry(&self.resolve(from)?)?;
        let target = self.resolve(to)?;
        let parent = target
            .parent()
            .filter(|parent| parent.is_dir())
            .ok_or_else(|| AppError::new("NOT_DIRECTORY", to))?;
        let parent = self.canonical_workspace_path(parent)?;
        if metadata.is_dir() && parent.starts_with(&source) {
            return Err(AppError::new("INVALID_MOVE_TARGET", to));
        }
        let target = parent.join(
            target
                .file_name()
                .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", to))?,
        );
        match target.symlink_metadata() {
            Ok(_) => {
                #[cfg(windows)]
                if is_case_only_move(&source, &target) {
                    return Ok((source, target));
                }
                Err(AppError::new("ALREADY_EXISTS", to))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok((source, target)),
            Err(error) => Err(error.into()),
        }
    }

    pub fn copy_entry(&self, from: &str, to: &str) -> AppResult<u64> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let source = self.resolve(from)?;
        let target = self.resolve(to)?;
        let (source, _) = self.checked_regular_entry(&source)?;
        let parent = target
            .parent()
            .filter(|parent| parent.is_dir())
            .ok_or_else(|| AppError::new("NOT_DIRECTORY", to))?;
        let parent = self.canonical_workspace_path(parent)?;
        if parent.starts_with(&source) {
            return Err(AppError::new("INVALID_COPY_TARGET", to));
        }
        let target = parent.join(
            target
                .file_name()
                .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", to))?,
        );
        match target.symlink_metadata() {
            Ok(_) => return Err(AppError::new("ALREADY_EXISTS", to)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let staging = tempfile::Builder::new()
            .prefix(COPY_STAGING_PREFIX)
            .tempdir_in(&parent)?;
        let staged = staging.path().join("entry");
        self.copy_saved_tree(source, staged.clone())?;
        if self.canonical_workspace_path(staging.path())? != staging.path() {
            return Err(AppError::new("PATH_OUTSIDE_WORKSPACE", to));
        }
        if let Err(error) = rename_without_replacement(&staged, &target) {
            if error.kind() == io::ErrorKind::AlreadyExists || target.symlink_metadata().is_ok() {
                return Err(AppError::new("ALREADY_EXISTS", to));
            }
            return Err(error.into());
        }
        Ok(self.changed())
    }

    pub fn reveal_path(&self, path: &str) -> AppResult<PathBuf> {
        if path.is_empty() {
            return self.canonical_workspace_path(&self.root);
        }
        let (resolved, _) = self.checked_regular_entry(&self.resolve(path)?)?;
        Ok(resolved)
    }

    fn canonical_workspace_path(&self, path: &Path) -> AppResult<PathBuf> {
        let canonical = path.canonicalize()?;
        if !canonical.starts_with(&self.root) {
            return Err(AppError::new(
                "PATH_OUTSIDE_WORKSPACE",
                path.display().to_string(),
            ));
        }
        Ok(canonical)
    }

    fn checked_regular_entry(&self, path: &Path) -> AppResult<(PathBuf, fs::Metadata)> {
        let metadata = path.symlink_metadata().map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                AppError::new("NOT_FOUND", path.display().to_string())
            } else {
                error.into()
            }
        })?;
        if !regular_entry(&metadata) {
            return Err(AppError::new(
                "UNSUPPORTED_ENTRY",
                path.display().to_string(),
            ));
        }
        Ok((self.canonical_workspace_path(path)?, metadata))
    }

    fn copy_saved_tree(&self, source: PathBuf, target: PathBuf) -> AppResult<()> {
        let mut pending = vec![(source, target)];
        while let Some((source, target)) = pending.pop() {
            let (source, metadata) = self.checked_regular_entry(&source)?;
            if metadata.is_dir() {
                fs::create_dir(&target)?;
                for child in fs::read_dir(&source)? {
                    let child = child?;
                    let name = child.file_name();
                    if !is_copy_staging_path(Path::new(&name)) {
                        pending.push((child.path(), target.join(name)));
                    }
                }
            } else {
                copy_regular_file(&source, &target)?;
            }
        }
        Ok(())
    }

    pub fn move_reviewed(
        &self,
        from: &str,
        to: &str,
        changes: &[ReviewedChange],
    ) -> AppResult<u64> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        let (source, target) = self.move_paths(from, to)?;
        self.validate_changes(changes)?;
        rename_move(&source, &target, to)?;
        let moved_changes: Vec<ReviewedChange> = changes
            .iter()
            .cloned()
            .map(|mut change| {
                if change.path == from {
                    change.path = to.into();
                } else if let Some(suffix) = change.path.strip_prefix(&format!("{from}/")) {
                    change.path = format!("{to}/{suffix}");
                }
                change
            })
            .collect();
        match self.apply_changes_locked(&moved_changes) {
            Ok(revision) => Ok(if changes.is_empty() {
                self.changed()
            } else {
                revision
            }),
            Err(error) => {
                if let Err(rollback) = rename_without_replacement(&target, &source) {
                    Err(AppError::new(
                        "ROLLBACK_FAILED",
                        format!(
                            "edit: {}; move rollback: {rollback}",
                            error.detail.unwrap_or_default()
                        ),
                    ))
                } else {
                    Err(error)
                }
            }
        }
    }

    pub fn apply_changes(&self, changes: &[ReviewedChange]) -> AppResult<u64> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "write lock"))?;
        self.apply_changes_locked(changes)
    }

    fn validate_changes(&self, changes: &[ReviewedChange]) -> AppResult<()> {
        if changes.len() > 100
            || changes
                .iter()
                .map(|change| change.before.len().saturating_add(change.after.len()))
                .sum::<usize>()
                > 16 * 1024 * 1024
        {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "review exceeds 100 files or 16 MiB",
            ));
        }
        let mut seen = std::collections::HashSet::new();
        for change in changes {
            let path = self.resolve(&change.path)?;
            let canonical = if path.exists() {
                path.canonicalize()?
            } else {
                path.clone()
            };
            if !seen.insert(canonical) {
                return Err(AppError::new("DUPLICATE_PATH", &change.path));
            }
            if change.expected_revision == "absent" {
                if path.exists() || !change.before.is_empty() {
                    return Err(AppError::new("EXTERNAL_CHANGE", change.path.clone()));
                }
            } else {
                let bytes = read_bounded(&path, MAX_DOCUMENT_BYTES)?;
                if fingerprint(&bytes) != change.expected_revision
                    || bytes != change.before.as_bytes()
                {
                    return Err(AppError::new("EXTERNAL_CHANGE", change.path.clone()));
                }
            }
        }
        Ok(())
    }

    fn apply_changes_locked(&self, changes: &[ReviewedChange]) -> AppResult<u64> {
        if changes.is_empty() {
            return Ok(self.revision());
        }
        self.validate_changes(changes)?;
        let mut staged = Vec::with_capacity(changes.len());
        for change in changes {
            let path = self.resolve(&change.path)?;
            let bytes = if change.expected_revision == "absent" {
                None
            } else {
                Some(fs::read(&path)?)
            };
            staged.push((path, bytes, change.after.as_bytes().to_vec()));
        }
        let mut committed: Vec<(PathBuf, Option<Vec<u8>>)> = Vec::new();
        for (path, before, after) in &staged {
            let write_result = match before {
                Some(bytes) => match fs::read(path) {
                    Ok(current) if fingerprint(&current) == fingerprint(bytes) => {
                        atomic_write(path, after)
                    }
                    Ok(_) => Err(AppError::new("EXTERNAL_CHANGE", path.display().to_string())),
                    Err(error) => Err(error.into()),
                },
                None => atomic_create(path, after),
            };
            if let Err(error) = write_result {
                let mut rollback_errors = Vec::new();
                for (rollback_path, rollback_bytes) in committed.into_iter().rev() {
                    let rolled_back = match rollback_bytes {
                        Some(bytes) => atomic_write(&rollback_path, &bytes),
                        None => fs::remove_file(&rollback_path).map_err(AppError::from),
                    };
                    if let Err(e) = rolled_back {
                        rollback_errors.push(e.detail.unwrap_or_default());
                    }
                }
                if !rollback_errors.is_empty() {
                    return Err(AppError::new(
                        "ROLLBACK_FAILED",
                        format!(
                            "commit: {}; rollback: {}",
                            error.detail.unwrap_or_default(),
                            rollback_errors.join("; ")
                        ),
                    ));
                }
                return Err(error);
            }
            committed.push((path.clone(), before.clone()));
        }
        Ok(self.changed())
    }

    pub fn tree(
        &self,
        directory: Option<&str>,
        cursor: usize,
        limit: usize,
    ) -> AppResult<TreePage> {
        let dir = match directory {
            Some(p) if !p.is_empty() => self.resolve(p)?,
            _ => self.root.clone(),
        };
        let revision = self.revision();
        let cached = self
            .tree_cache
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "tree cache lock"))?
            .get(&dir)
            .filter(|(cached_revision, _)| *cached_revision == revision)
            .map(|(_, entries)| entries.clone());
        let entries = if let Some(entries) = cached {
            entries
        } else {
            let mut entries = fs::read_dir(&dir)?
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name == ".open-latex-ide"
                        || name.starts_with(COPY_STAGING_PREFIX)
                        || invalid_windows_name(&name)
                    {
                        return None;
                    }
                    let path = entry.path();
                    let metadata = path.symlink_metadata().ok()?;
                    if !regular_entry(&metadata) {
                        return None;
                    }
                    Some(TreeEntry {
                        path: path
                            .strip_prefix(&self.root)
                            .ok()?
                            .to_string_lossy()
                            .replace('\\', "/"),
                        name,
                        kind: if metadata.is_dir() {
                            EntryKind::Directory
                        } else {
                            EntryKind::File
                        },
                        size: if metadata.is_file() {
                            Some(metadata.len())
                        } else {
                            None
                        },
                    })
                })
                .collect::<Vec<_>>();
            entries.sort_by(|a, b| {
                a.kind
                    .cmp(&b.kind)
                    .reverse()
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            });
            let entries = Arc::new(entries);
            if self.revision() == revision {
                let mut cache = self
                    .tree_cache
                    .lock()
                    .map_err(|_| AppError::new("INTERNAL", "tree cache lock"))?;
                if cache.len() >= 64 && !cache.contains_key(&dir) {
                    cache.clear();
                }
                cache.insert(dir, (revision, entries.clone()));
            }
            entries
        };
        let total = entries.len();
        let end = cursor.saturating_add(limit.clamp(1, 500)).min(total);
        let entries = if cursor < total {
            entries[cursor..end].to_vec()
        } else {
            Vec::new()
        };
        Ok(TreePage {
            entries,
            next_cursor: (end < total).then_some(end),
            workspace_revision: self.revision(),
        })
    }
}

fn rename_move(source: &Path, target: &Path, relative_target: &str) -> AppResult<()> {
    rename_without_replacement(source, target).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            AppError::new("ALREADY_EXISTS", relative_target)
        } else {
            error.into()
        }
    })
}

#[cfg(windows)]
fn is_case_only_move(source: &Path, target: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Globalization::{CompareStringOrdinal, CSTR_EQUAL};

    let (Some(from), Some(to)) = (source.file_name(), target.file_name()) else {
        return false;
    };
    if from == to || source.parent() != target.parent() {
        return false;
    }
    let from_wide: Vec<_> = from.encode_wide().chain([0]).collect();
    let to_wide: Vec<_> = to.encode_wide().chain([0]).collect();
    // The buffers are live, NUL-terminated filenames. Windows supplies the case table.
    if unsafe { CompareStringOrdinal(from_wide.as_ptr(), -1, to_wide.as_ptr(), -1, 1) }
        != CSTR_EQUAL
    {
        return false;
    }
    let (Ok(actual_source), Ok(actual_target)) = (source.canonicalize(), target.canonicalize())
    else {
        return false;
    };
    actual_source == actual_target
        && actual_source.file_name() == Some(from)
        && source
            .symlink_metadata()
            .is_ok_and(|metadata| regular_entry(&metadata))
        && target
            .symlink_metadata()
            .is_ok_and(|metadata| regular_entry(&metadata))
}

pub(crate) fn is_copy_staging_path(path: &Path) -> bool {
    path.components().any(|part| {
        part.as_os_str()
            .to_str()
            .is_some_and(|name| name.starts_with(COPY_STAGING_PREFIX))
    })
}

pub(crate) fn regular_entry(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file() || metadata.is_dir()
}

pub(crate) fn open_regular_file(source: &Path) -> AppResult<(fs::File, fs::Metadata)> {
    #[cfg(windows)]
    let input = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(source)?
    };
    #[cfg(any(target_os = "linux", target_vendor = "apple"))]
    let input = {
        use rustix::fs::{open, Mode, OFlags};
        fs::File::from(
            open(
                source,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK,
                Mode::empty(),
            )
            .map_err(io::Error::from)?,
        )
    };
    #[cfg(not(any(windows, target_os = "linux", target_vendor = "apple")))]
    let input = fs::File::open(source)?;

    let metadata = input.metadata()?;
    if !metadata.is_file() || !regular_entry(&metadata) {
        return Err(AppError::new(
            "UNSUPPORTED_ENTRY",
            source.display().to_string(),
        ));
    }
    Ok((input, metadata))
}

fn copy_regular_file(source: &Path, target: &Path) -> AppResult<()> {
    let (mut input, _metadata) = open_regular_file(source)?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    io::copy(&mut input, &mut output)?;
    #[cfg(unix)]
    output.set_permissions(_metadata.permissions())?;
    Ok(())
}

#[cfg(windows)]
fn rename_without_replacement(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let source: Vec<_> = source.as_os_str().encode_wide().chain([0]).collect();
    let target: Vec<_> = target.as_os_str().encode_wide().chain([0]).collect();
    // Both pointers reference live, NUL-terminated UTF-16 paths.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_vendor = "apple"))]
fn rename_without_replacement(source: &Path, target: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    renameat_with(CWD, source, CWD, target, RenameFlags::NOREPLACE).map_err(io::Error::from)
}

#[cfg(not(any(windows, target_os = "linux", target_vendor = "apple")))]
fn rename_without_replacement(_source: &Path, _target: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Atomic rename is unsupported on this platform",
    ))
}

fn path_contains(root: &Path, candidate: &Path) -> bool {
    let root_parts: Vec<_> = root
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    let candidate_parts: Vec<_> = candidate
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    candidate_parts.starts_with(&root_parts)
}

pub(crate) fn invalid_windows_name(name: &str) -> bool {
    if name.ends_with(['.', ' '])
        || name.contains(':')
        || name
            .chars()
            .any(|c| c.is_control() || "<>\"|?*".contains(c))
    {
        return true;
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn fingerprint(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

pub fn atomic_write(path: &Path, content: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", path.display().to_string()))?;
    let mut temp = tempfile::Builder::new()
        .prefix(".oli-tmp-")
        .tempfile_in(parent)?;
    temp.write_all(content)?;
    temp.as_file().sync_all()?;
    temp.persist(path)
        .map_err(|e| AppError::new("IO_ERROR", e.to_string()))?;
    Ok(())
}

pub(crate) fn atomic_create(path: &Path, content: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::new("PATH_OUTSIDE_WORKSPACE", path.display().to_string()))?;
    let mut temp = tempfile::Builder::new()
        .prefix(".oli-tmp-")
        .tempfile_in(parent)?;
    temp.write_all(content)?;
    temp.as_file().sync_all()?;
    fs::hard_link(temp.path(), path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            AppError::new("ALREADY_EXISTS", path.display().to_string())
        } else {
            e.into()
        }
    })?;
    Ok(())
}

#[derive(Default)]
struct WorkspaceRegistry {
    active: HashMap<String, Arc<Workspace>>,
    retired_revisions: HashMap<String, u64>,
}

#[derive(Default)]
pub struct Workspaces {
    registry: Mutex<WorkspaceRegistry>,
    owners: Mutex<HashMap<String, String>>,
}

impl Workspaces {
    pub fn open(&self, root: &Path) -> AppResult<Arc<Workspace>> {
        let canonical = root.canonicalize()?;
        if !canonical.is_dir() {
            return Err(AppError::new(
                "NOT_DIRECTORY",
                canonical.display().to_string(),
            ));
        }
        let id = fingerprint(canonical.to_string_lossy().to_lowercase().as_bytes());
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?;
        if let Some(workspace) = registry.active.get(&id) {
            return Ok(workspace.clone());
        }
        let revision = registry.retired_revisions.remove(&id).unwrap_or(0);
        let workspace = Arc::new(Workspace {
            id: id.clone(),
            root: canonical,
            revision: Mutex::new(WorkspaceRevision {
                value: revision,
                retired: false,
            }),
            write_lock: Mutex::new(()),
            tree_cache: Mutex::new(HashMap::new()),
            main_documents: Mutex::new(None),
        });
        registry.active.insert(id, workspace.clone());
        Ok(workspace)
    }

    pub fn get(&self, id: &str) -> AppResult<Arc<Workspace>> {
        self.registry
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?
            .active
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::new("WORKSPACE_NOT_OPEN", id))
    }

    pub fn owner(&self, id: &str) -> AppResult<Option<String>> {
        Ok(self
            .owners
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "owner lock"))?
            .get(id)
            .cloned())
    }
    #[cfg(test)]
    pub fn bind(&self, id: &str, window_label: &str) -> AppResult<()> {
        self.get(id)?;
        self.owners
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "owner lock"))?
            .insert(id.into(), window_label.into());
        Ok(())
    }
    pub fn replace_binding(
        &self,
        id: &str,
        window_label: &str,
        expected_old: Option<&str>,
    ) -> AppResult<()> {
        self.get(id)?;
        let mut owners = self
            .owners
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "owner lock"))?;
        let actual_old = owners
            .iter()
            .find(|(_, owner)| owner.as_str() == window_label)
            .map(|(id, _)| id.as_str());
        if actual_old != expected_old {
            return Err(AppError::new("OPEN_STALE", "window workspace changed"));
        }
        if owners.contains_key(id) {
            return Err(AppError::new("WORKSPACE_OWNED", id));
        }
        if let Some(old) = expected_old {
            owners.remove(old);
        }
        owners.insert(id.into(), window_label.into());
        Ok(())
    }
    pub fn get_for(&self, id: &str, window_label: &str) -> AppResult<Arc<Workspace>> {
        if self.owner(id)?.as_deref() != Some(window_label) {
            return Err(AppError::new("WORKSPACE_NOT_OWNED", id));
        }
        self.get(id)
    }
    pub fn for_window(&self, label: &str) -> AppResult<Option<Arc<Workspace>>> {
        let id = self
            .owners
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "owner lock"))?
            .iter()
            .find(|(_, owner)| owner.as_str() == label)
            .map(|(id, _)| id.clone());
        id.map(|id| self.get(&id)).transpose()
    }

    pub fn close(&self, id: &str) -> AppResult<()> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?;
        if let Some(workspace) = registry.active.remove(id) {
            registry
                .retired_revisions
                .insert(id.to_owned(), workspace.retire());
        }
        self.owners
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "owner lock"))?
            .remove(id);
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Directory,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub name: String,
    pub kind: EntryKind,
    pub size: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreePage {
    pub entries: Vec<TreeEntry>,
    pub next_cursor: Option<usize>,
    pub workspace_revision: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub path: String,
    pub content: String,
    pub revision: String,
    pub workspace_revision: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub path: String,
    pub revision: String,
    pub workspace_revision: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedChange {
    pub path: String,
    pub before: String,
    pub after: String,
    pub expected_revision: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopened_workspace_advances_past_its_previous_session() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let spaces = Workspaces::default();
        let old = spaces.open(first.path()).unwrap();
        let other = spaces.open(second.path()).unwrap();
        let revision = old.external_changed();
        let retired_revision = old.retire();
        assert!(!old.accepts_revision(revision));
        assert!(!old.accepts_revision(retired_revision));
        spaces.close(&old.id).unwrap();

        let reopened = spaces.open(first.path()).unwrap();
        assert_eq!(reopened.id, old.id);
        assert!(reopened.revision() > revision);
        assert!(!reopened.accepts_revision(revision));
        assert!(reopened.accepts_revision(retired_revision));
        assert_eq!(old.external_changed(), retired_revision);
        assert_eq!(other.revision(), 0);
        assert_eq!(reopened.external_changed(), retired_revision + 1);
        assert_eq!(
            spaces.open(first.path()).unwrap().revision(),
            reopened.revision()
        );
    }

    #[test]
    fn replace_binding_checks_current_owner_and_preserves_old_on_failure() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let spaces = Workspaces::default();
        let old = spaces.open(first.path()).unwrap();
        let target = spaces.open(second.path()).unwrap();
        spaces.bind(&old.id, "main").unwrap();
        assert_eq!(
            spaces
                .replace_binding(&target.id, "main", None)
                .unwrap_err()
                .code,
            "OPEN_STALE"
        );
        assert_eq!(spaces.for_window("main").unwrap().unwrap().id, old.id);
        spaces
            .replace_binding(&target.id, "main", Some(&old.id))
            .unwrap();
        assert_eq!(spaces.for_window("main").unwrap().unwrap().id, target.id);
        assert_eq!(spaces.owner(&old.id).unwrap(), None);
    }
    #[test]
    fn missing_document_has_distinct_error_from_other_read_failures() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        assert_eq!(ws.read("missing.tex").unwrap_err().code, "FILE_NOT_FOUND");
        fs::create_dir(root.path().join("directory.tex")).unwrap();
        assert_ne!(ws.read("directory.tex").unwrap_err().code, "FILE_NOT_FOUND");
    }
    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("run mklink for junction test");
        assert!(
            output.status.success(),
            "junction creation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[test]
    fn rejects_traversal_and_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        assert!(ws.resolve("../outside").is_err());
        assert!(ws.resolve("C:/Windows/win.ini").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), root.path().join("link")).unwrap();
            assert!(ws.resolve("link/secret").is_err());
        }
        #[cfg(windows)]
        {
            junction(&root.path().join("link"), outside.path());
            assert_eq!(
                ws.resolve("link/secret").unwrap_err().code,
                "PATH_OUTSIDE_WORKSPACE"
            );
            assert_eq!(
                ws.resolve("link").unwrap_err().code,
                "PATH_OUTSIDE_WORKSPACE"
            );
        }
        for bad in [
            "CON",
            "aux.txt",
            "foo:stream",
            "trailing.",
            "trailing ",
            "a\\b",
        ] {
            assert_eq!(
                ws.resolve(bad).unwrap_err().code,
                "PATH_OUTSIDE_WORKSPACE",
                "{bad}"
            );
        }
    }
    #[test]
    fn tree_cache_rebuilds_after_revision_and_skips_links() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(root.path().join("first.tex"), "one").unwrap();
        let staging = Path::new(".oli-tmp-copy-abcdef").join("entry");
        fs::create_dir_all(root.path().join(&staging)).unwrap();
        assert!(is_copy_staging_path(&staging.join("main.tex")));
        let ws = Workspaces::default().open(root.path()).unwrap();
        assert_eq!(ws.tree(None, 0, 10).unwrap().entries.len(), 1);
        fs::write(root.path().join("second.tex"), "two").unwrap();
        assert_eq!(ws.tree(None, 0, 10).unwrap().entries.len(), 1);
        ws.external_changed();
        assert_eq!(ws.tree(None, 0, 10).unwrap().entries.len(), 2);
        #[cfg(windows)]
        junction(&root.path().join("outside"), outside.path());
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), root.path().join("outside")).unwrap();
        ws.external_changed();
        assert_eq!(ws.tree(None, 0, 10).unwrap().entries.len(), 2);
    }

    #[test]
    fn rename_changes_the_spelling_of_a_file() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::write(root.path().join("Übersicht.tex"), "contents").unwrap();
        fs::write(root.path().join("existing.tex"), "preserved").unwrap();
        let before = ws.revision();

        for collision in ["Übersicht.tex", "existing.tex"] {
            assert_eq!(
                ws.move_entry("Übersicht.tex", collision).unwrap_err().code,
                "ALREADY_EXISTS"
            );
        }
        assert_eq!(ws.revision(), before);
        assert_eq!(
            ws.move_entry("Übersicht.tex", "übersicht.tex").unwrap(),
            before + 1
        );
        assert_eq!(ws.read("übersicht.tex").unwrap().content, "contents");
        assert_eq!(ws.read("existing.tex").unwrap().content, "preserved");
        let entries = ws.tree(None, 0, 20).unwrap().entries;
        assert!(entries.iter().any(|entry| entry.path == "übersicht.tex"));
        assert!(entries.iter().all(|entry| entry.path != "Übersicht.tex"));
    }

    #[test]
    fn move_preflight_checks_destination_and_moves_between_folders() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::create_dir_all(root.path().join("source/nested")).unwrap();
        fs::create_dir(root.path().join("destination")).unwrap();
        fs::write(root.path().join("source/paper.tex"), "paper").unwrap();
        fs::write(root.path().join("destination/paper.tex"), "existing").unwrap();
        let before = ws.revision();

        assert_eq!(
            ws.validate_move("source", "source/nested/source")
                .unwrap_err()
                .code,
            "INVALID_MOVE_TARGET"
        );
        assert_eq!(
            ws.validate_move("source", "missing/source")
                .unwrap_err()
                .code,
            "NOT_DIRECTORY"
        );
        assert_eq!(
            ws.validate_move("source/paper.tex", "destination/paper.tex")
                .unwrap_err()
                .code,
            "ALREADY_EXISTS"
        );
        assert_eq!(ws.revision(), before);

        let (source, target) = ws.move_paths("source", "destination/source").unwrap();
        fs::create_dir(&target).unwrap();
        assert_eq!(
            rename_move(&source, &target, "destination/source")
                .unwrap_err()
                .code,
            "ALREADY_EXISTS"
        );
        fs::remove_dir(&target).unwrap();
        assert_eq!(
            ws.move_entry("source", "destination/source").unwrap(),
            before + 1
        );
        assert!(!source.exists());
        assert_eq!(
            ws.read("destination/source/paper.tex").unwrap().content,
            "paper"
        );
        assert_eq!(
            ws.read("destination/paper.tex").unwrap().content,
            "existing"
        );
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn move_preflight_rejects_a_folder_aliased_to_its_own_descendant() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let nested = root.path().join("source").join("nested");
        let alias = root.path().join("alias");
        fs::create_dir_all(&nested).unwrap();
        #[cfg(windows)]
        junction(&alias, &nested);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&nested, &alias).unwrap();

        assert_eq!(
            ws.validate_move("source", "alias/source").unwrap_err().code,
            "INVALID_MOVE_TARGET"
        );
        assert_eq!(
            ws.move_entry("source", "alias/source").unwrap_err().code,
            "INVALID_MOVE_TARGET"
        );
        assert!(nested.is_dir());
    }

    #[test]
    fn reviewed_rename_changes_a_folders_spelling_and_edits_its_contents() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let source = root.path().join("Quellen");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("main.tex"), "saved").unwrap();
        let before = ws.revision();

        let revision = ws
            .move_reviewed(
                "Quellen",
                "quellen",
                &[ReviewedChange {
                    path: "Quellen/main.tex".into(),
                    before: "saved".into(),
                    after: "updated".into(),
                    expected_revision: fingerprint(b"saved"),
                }],
            )
            .unwrap();

        assert_eq!(revision, before + 1);
        assert_eq!(ws.read("quellen/main.tex").unwrap().content, "updated");
        assert_eq!(ws.tree(None, 0, 20).unwrap().entries[0].path, "quellen");
    }

    #[cfg(windows)]
    #[test]
    fn failed_reviewed_rename_restores_original_spelling_and_contents() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let source = root.path().join("Quellen");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("main.tex"), "saved").unwrap();
        let locked_path = root.path().join("locked.tex");
        fs::write(&locked_path, "locked").unwrap();
        let _locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(locked_path)
            .unwrap();
        let before = ws.revision();

        let error = ws
            .move_reviewed(
                "Quellen",
                "quellen",
                &[
                    ReviewedChange {
                        path: "Quellen/main.tex".into(),
                        before: "saved".into(),
                        after: "updated".into(),
                        expected_revision: fingerprint(b"saved"),
                    },
                    ReviewedChange {
                        path: "locked.tex".into(),
                        before: "locked".into(),
                        after: "updated".into(),
                        expected_revision: fingerprint(b"locked"),
                    },
                ],
            )
            .unwrap_err();

        assert_eq!(error.code, "IO_ERROR");
        assert_eq!(ws.revision(), before);
        assert_eq!(ws.read("Quellen/main.tex").unwrap().content, "saved");
        assert_eq!(ws.read("locked.tex").unwrap().content, "locked");
        assert_eq!(ws.tree(None, 0, 20).unwrap().entries[0].path, "Quellen");
    }

    #[test]
    fn copy_entry_preserves_binary_files_and_empty_directories() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let contents = [0, 0xff, 0x12, 0x80];
        fs::create_dir_all(root.path().join("Quellen/Abbildungen/leer")).unwrap();
        fs::write(root.path().join("Quellen/Abbildungen/größe.bin"), contents).unwrap();
        fs::write(root.path().join("Quellen/haupt.tex"), "saved TeX").unwrap();
        let before = ws.revision();
        assert_eq!(ws.tree(None, 0, 50).unwrap().entries.len(), 1);

        assert_eq!(ws.copy_entry("Quellen", "Kopie").unwrap(), before + 1);
        assert_eq!(
            fs::read(root.path().join("Kopie/Abbildungen/größe.bin")).unwrap(),
            contents,
        );
        assert!(root.path().join("Kopie/Abbildungen/leer").is_dir());
        assert_eq!(
            fs::read_to_string(root.path().join("Kopie/haupt.tex")).unwrap(),
            "saved TeX",
        );
        assert!(ws
            .tree(None, 0, 50)
            .unwrap()
            .entries
            .iter()
            .any(|entry| entry.path == "Kopie"));
        assert_eq!(
            ws.copy_entry("Quellen/haupt.tex", "main.tex").unwrap(),
            before + 2
        );
        assert_eq!(
            fs::read(root.path().join("main.tex")).unwrap(),
            b"saved TeX"
        );
    }

    #[test]
    fn copy_entry_rejects_existing_targets_and_recursive_destinations() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::create_dir_all(root.path().join("source/child")).unwrap();
        fs::create_dir(root.path().join("destination")).unwrap();
        fs::write(root.path().join("source/main.tex"), "source").unwrap();
        fs::write(root.path().join("main.tex"), "keep this").unwrap();
        let before = ws.revision();

        for (from, to, code) in [
            ("source/main.tex", "main.tex", "ALREADY_EXISTS"),
            ("source", "destination", "ALREADY_EXISTS"),
            ("source", "source/child/copy", "INVALID_COPY_TARGET"),
            ("source", "../outside", "PATH_OUTSIDE_WORKSPACE"),
        ] {
            assert_eq!(ws.copy_entry(from, to).unwrap_err().code, code);
        }
        assert_eq!(ws.revision(), before);
        assert_eq!(
            fs::read(root.path().join("main.tex")).unwrap(),
            b"keep this"
        );
        assert!(!root.path().join("source/child/copy").exists());
        assert_eq!(
            fs::read_dir(root.path().join("destination"))
                .unwrap()
                .count(),
            0
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn copy_entry_cleans_staging_when_a_child_is_a_symlink_or_junction() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::create_dir(root.path().join("source")).unwrap();
        fs::write(root.path().join("source/main.tex"), "saved source").unwrap();
        let link = root.path().join("source").join("linked");
        #[cfg(windows)]
        junction(&link, outside.path());
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();

        let before = ws.revision();
        assert_eq!(
            ws.copy_entry("source", "copy").unwrap_err().code,
            "UNSUPPORTED_ENTRY"
        );
        assert_eq!(ws.revision(), before);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
        assert_eq!(
            ws.reveal_path("source/linked").unwrap_err().code,
            "PATH_OUTSIDE_WORKSPACE",
        );
    }

    #[test]
    fn staged_entry_rename_never_replaces_an_existing_directory() {
        let root = tempfile::tempdir().unwrap();
        let staged = root.path().join("stage");
        let destination = root.path().join("destination");
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("main.tex"), "saved source").unwrap();
        fs::create_dir(&destination).unwrap();

        assert!(rename_without_replacement(&staged, &destination).is_err());
        assert!(staged.join("main.tex").is_file());
        assert_eq!(fs::read_dir(destination).unwrap().count(), 0);
    }

    #[test]
    fn reveal_path_resolves_only_existing_workspace_entries() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::create_dir(root.path().join("Quellen")).unwrap();
        fs::write(root.path().join("Quellen/haupt.tex"), "saved TeX").unwrap();

        assert_eq!(ws.reveal_path("").unwrap(), ws.root);
        assert_eq!(ws.reveal_path("Quellen").unwrap(), ws.root.join("Quellen"));
        assert_eq!(
            ws.reveal_path("Quellen/haupt.tex").unwrap(),
            ws.root.join("Quellen/haupt.tex")
        );
        assert_eq!(
            ws.reveal_path("../outside").unwrap_err().code,
            "PATH_OUTSIDE_WORKSPACE"
        );
        assert_eq!(ws.reveal_path("missing.tex").unwrap_err().code, "NOT_FOUND");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn copy_and_reveal_reject_paths_outside_the_case_sensitive_workspace() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("Project");
        let outside = parent.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(root.join("main.tex"), "workspace").unwrap();
        fs::write(outside.join("main.tex"), "outside").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("linked")).unwrap();
        let ws = Workspaces::default().open(&root).unwrap();

        for error in [
            ws.copy_entry("linked/main.tex", "copy.tex").unwrap_err(),
            ws.copy_entry("main.tex", "linked/copy.tex").unwrap_err(),
            ws.reveal_path("linked/main.tex").unwrap_err(),
        ] {
            assert_eq!(error.code, "PATH_OUTSIDE_WORKSPACE");
        }
        assert!(!root.join("copy.tex").exists());
        assert!(!outside.join("copy.tex").exists());
    }

    #[test]
    fn stale_save_and_transaction_leave_content_unchanged() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("a.tex"), "old").unwrap();
        fs::write(root.path().join("b.tex"), "other").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let a = ws.read("a.tex").unwrap();
        fs::write(root.path().join("a.tex"), "external").unwrap();
        assert_eq!(
            ws.save("a.tex", "new", &a.revision).unwrap_err().code,
            "EXTERNAL_CHANGE"
        );
        let b = ws.read("b.tex").unwrap();
        let changes = vec![
            ReviewedChange {
                path: "b.tex".into(),
                before: b.content,
                after: "changed".into(),
                expected_revision: b.revision,
            },
            ReviewedChange {
                path: "a.tex".into(),
                before: "old".into(),
                after: "bad".into(),
                expected_revision: a.revision,
            },
        ];
        assert!(ws.apply_changes(&changes).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("b.tex")).unwrap(),
            "other"
        );
    }
    #[test]
    fn reviewed_create_requires_absence_and_is_transactional() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("main.tex"), "start").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let doc = ws.read("main.tex").unwrap();
        let changes = vec![
            ReviewedChange {
                path: "main.tex".into(),
                before: doc.content,
                after: "changed".into(),
                expected_revision: doc.revision,
            },
            ReviewedChange {
                path: ".latexmkrc".into(),
                before: String::new(),
                after: "$pdf_mode=1;".into(),
                expected_revision: "absent".into(),
            },
        ];
        ws.apply_changes(&changes).unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join(".latexmkrc")).unwrap(),
            "$pdf_mode=1;"
        );
        assert!(ws.apply_changes(&changes).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("main.tex")).unwrap(),
            "changed"
        );
    }
    #[cfg(any(unix, windows))]
    #[test]
    fn internal_root_link_deletion_keeps_root() {
        let root = tempfile::tempdir().unwrap();
        let alias = root.path().join("alias");
        fs::write(root.path().join("keep.txt"), "keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path(), &alias).unwrap();
        #[cfg(windows)]
        junction(&alias, root.path());
        let ws = Workspaces::default().open(root.path()).unwrap();
        ws.delete("alias", None).unwrap();
        assert_eq!(
            alias.symlink_metadata().unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        assert_eq!(
            fs::read_to_string(root.path().join("keep.txt")).unwrap(),
            "keep"
        );
    }
    #[cfg(windows)]
    #[test]
    fn native_smoke_deep_path_reads_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp
            .path()
            .join("folder with spaces")
            .join("unicode-Übung")
            .join("nested");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("main.tex"), "\\documentclass{article}").unwrap();
        let ws = Workspaces::default().open(&root).unwrap();
        assert!(ws
            .read("main.tex")
            .unwrap()
            .content
            .contains("\\documentclass"));
        assert_eq!(ws.tree(None, 0, 10).unwrap().entries[0].path, "main.tex");
    }
    #[cfg(windows)]
    #[test]
    fn mid_commit_failure_rolls_back_earlier_file() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("a.tex"), "alpha").unwrap();
        fs::write(root.path().join("b.tex"), "beta").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(root.path().join("b.tex"))
            .unwrap();
        let edits = [
            ReviewedChange {
                path: "a.tex".into(),
                before: "alpha".into(),
                after: "changed".into(),
                expected_revision: fingerprint(b"alpha"),
            },
            ReviewedChange {
                path: "b.tex".into(),
                before: "beta".into(),
                after: "changed".into(),
                expected_revision: fingerprint(b"beta"),
            },
        ];
        assert!(ws.apply_changes(&edits).is_err());
        drop(locked);
        assert_eq!(
            fs::read_to_string(root.path().join("a.tex")).unwrap(),
            "alpha"
        );
        assert_eq!(
            fs::read_to_string(root.path().join("b.tex")).unwrap(),
            "beta"
        );
    }
}
