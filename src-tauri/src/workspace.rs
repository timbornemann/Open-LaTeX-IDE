use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

pub const MAX_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;
type TreeCache = HashMap<PathBuf, (u64, Arc<Vec<TreeEntry>>)>;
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
pub struct Workspace {
    pub id: String,
    pub root: PathBuf,
    revision: AtomicU64,
    write_lock: Mutex<()>,
    tree_cache: Mutex<TreeCache>,
}

impl Workspace {
    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }
    fn changed(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::SeqCst) + 1
    }
    pub fn external_changed(&self) -> u64 {
        self.changed()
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
        let source = self.resolve(from)?;
        let target = self.resolve(to)?;
        if !source.exists() {
            return Err(AppError::new("NOT_FOUND", from));
        }
        if target.exists() {
            return Err(AppError::new("ALREADY_EXISTS", to));
        }
        fs::rename(source, target)?;
        Ok(self.changed())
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
        let source = self.resolve(from)?;
        let target = self.resolve(to)?;
        if target.exists() {
            return Err(AppError::new("ALREADY_EXISTS", to));
        }
        self.validate_changes(changes)?;
        fs::rename(&source, &target)?;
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
                if let Err(rollback) = fs::rename(&target, &source) {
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
                    if name == ".open-latex-ide" || invalid_windows_name(&name) {
                        return None;
                    }
                    let path = entry.path();
                    let metadata = path.symlink_metadata().ok()?;
                    if metadata.file_type().is_symlink() {
                        return None;
                    }
                    #[cfg(windows)]
                    let reparse_point = {
                        use std::os::windows::fs::MetadataExt;
                        metadata.file_attributes() & 0x400 != 0
                    };
                    #[cfg(windows)]
                    if reparse_point {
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
pub struct Workspaces {
    pub items: Mutex<HashMap<String, Arc<Workspace>>>,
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
        let mut items = self
            .items
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?;
        Ok(items
            .entry(id.clone())
            .or_insert_with(|| {
                Arc::new(Workspace {
                    id,
                    root: canonical,
                    revision: AtomicU64::new(0),
                    write_lock: Mutex::new(()),
                    tree_cache: Mutex::new(HashMap::new()),
                })
            })
            .clone())
    }

    pub fn get(&self, id: &str) -> AppResult<Arc<Workspace>> {
        self.items
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?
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
        self.items
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "workspace lock"))?
            .remove(id);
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
