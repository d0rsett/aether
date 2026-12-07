//! Filesystem groups for a caller-owned durable journal. The caller retains all
//! old/new bytes before applying and serializes vault operations for the group.
use crate::{
    files::revision,
    inventory::Stamp,
    vault::{is_link, Vault},
    Error, Result,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
};

pub type Tree = BTreeMap<String, Stamp>;
pub struct Prepared {
    pub group: Group,
    pub objects: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub before: Tree,
    pub after: Tree,
}

impl Group {
    pub fn validate(&self, vault: &Vault) -> Result<()> {
        for path in self.changed_paths() {
            if path.len() > 1024
                || path
                    .split('/')
                    .any(|p| p.is_empty() || p == "." || p == ".." || p.len() > 255)
            {
                return Err(Error::InvalidPath(
                    "Недопустимый путь файловой группы.".into(),
                ));
            }
            vault.resolve(&path, false)?;
            if path.split('/').any(|p| {
                [".aether", ".obsidian", ".git"]
                    .iter()
                    .any(|reserved| p.eq_ignore_ascii_case(reserved))
            }) {
                return Err(Error::InvalidPath(
                    "Служебные каталоги не участвуют в обмене.".into(),
                ));
            }
            for stamp in self
                .before
                .get(&path)
                .into_iter()
                .chain(self.after.get(&path))
            {
                if let Stamp::File { sha256, bytes } = stamp {
                    if sha256.len() != 64
                        || !sha256
                            .bytes()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                        || *bytes > 64 * 1024 * 1024
                    {
                        return Err(Error::Conflict);
                    }
                }
            }
        }
        Ok(())
    }
    pub fn capture(
        vault: &Vault,
        before: Tree,
        after: Tree,
        replacements: &BTreeMap<String, Vec<u8>>,
    ) -> Result<Prepared> {
        let group = Self { before, after };
        group.validate(vault)?;
        let mut objects = BTreeMap::new();
        for path in group.changed_paths() {
            for (tree, future) in [(&group.before, false), (&group.after, true)] {
                if let Some(Stamp::File {
                    sha256,
                    bytes: length,
                }) = tree.get(&path)
                {
                    if objects.contains_key(sha256) {
                        continue;
                    }
                    let body = if future {
                        replacements.get(sha256).cloned()
                    } else {
                        None
                    }
                    .map(Ok)
                    .unwrap_or_else(|| vault.read_bytes(&path, *length))?;
                    if body.len() as u64 != *length || revision(&body) != *sha256 {
                        return Err(Error::Conflict);
                    }
                    objects.insert(sha256.clone(), body);
                }
            }
        }
        if objects.values().map(Vec::len).sum::<usize>() > 128 * 1024 * 1024 {
            return Err(Error::InvalidPath(
                "Группа файлов превышает 128 МиБ. Выполните операцию частями.".into(),
            ));
        }
        group.check(vault)?;
        Ok(Prepared { group, objects })
    }
    pub fn changed_paths(&self) -> BTreeSet<String> {
        self.before
            .keys()
            .chain(self.after.keys())
            .filter(|p| self.before.get(*p) != self.after.get(*p))
            .cloned()
            .collect()
    }

    /// Full preflight before retaining an intent: a changed member prevents all
    /// publication. Unrelated paths are left outside the group.
    pub fn check(&self, vault: &Vault) -> Result<()> {
        self.validate(vault)?;
        let actual = vault.transfer_inventory()?;
        let touched = self.changed_paths();
        for path in &touched {
            if actual.get(path) != self.before.get(path) {
                return Err(Error::Conflict);
            }
        }
        self.check_children(&actual, &touched)?;
        Ok(())
    }

    fn check_children(&self, actual: &Tree, touched: &BTreeSet<String>) -> Result<()> {
        for path in touched.iter().filter(|p| {
            self.before.get(*p) == Some(&Stamp::Directory)
                && self.after.get(*p) != Some(&Stamp::Directory)
        }) {
            if actual
                .keys()
                .any(|child| child.starts_with(&format!("{path}/")) && !touched.contains(child))
            {
                return Err(Error::Conflict);
            }
        }
        Ok(())
    }

    /// Resume an intent retained by the caller before any removal. Only retained
    /// before/after hashes and missing intermediate paths are accepted. Recovery
    /// never replaces unrelated content. A hook permits real crash-boundary tests.
    pub fn apply(
        &self,
        vault: &Vault,
        id: &str,
        bytes: &impl Fn(&str) -> Result<Vec<u8>>,
        hook: &mut impl FnMut(usize) -> Result<()>,
    ) -> Result<()> {
        self.validate(vault)?;
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(Error::Conflict);
        }
        let touched = self.changed_paths();
        let actual = vault.transfer_inventory()?;
        self.check_children(&actual, &touched)?;
        for path in &touched {
            if let Some(current) = actual.get(path) {
                if Some(current) != self.before.get(path) && Some(current) != self.after.get(path) {
                    return Err(Error::Conflict);
                }
            }
        }
        if touched.iter().all(|p| actual.get(p) == self.after.get(p)) {
            return self.barrier(vault);
        }
        let private = private(vault, id)?;
        let staging = Vault::open(&private)?;
        let manifest = serde_json::to_vec(self).map_err(|_| Error::Conflict)?;
        let manifest_path = staging.resolve("manifest.json", false)?;
        if manifest_path.exists() {
            let prior = staging.read_bytes("manifest.json", 64 * 1024 * 1024)?;
            if let Ok(prior) = serde_json::from_slice::<Group>(&prior) {
                if prior.before != self.before || prior.after != self.after {
                    return Err(Error::Conflict);
                }
            }
        }
        staging.stage_bytes("manifest.json", &manifest)?;
        let mut final_tree = actual.clone();
        for path in &touched {
            final_tree.remove(path);
            if let Some(stamp) = self.after.get(path) {
                final_tree.insert(path.clone(), stamp.clone());
            }
        }
        let directories = final_tree
            .iter()
            .filter(|(_, s)| **s == Stamp::Directory)
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>();
        let files = final_tree
            .iter()
            .filter(|(_, s)| matches!(s, Stamp::File { .. }))
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>();
        vault.validate_namespace(&directories, &files, &staging)?;
        // Recovery copies are normal files in recoverable trash, in addition to
        // the caller's durable byte store. Never truncate a published hard link.
        for stamp in touched
            .iter()
            .flat_map(|p| self.before.get(p).into_iter().chain(self.after.get(p)))
        {
            if let Stamp::File {
                sha256,
                bytes: length,
            } = stamp
            {
                let body = bytes(sha256)?;
                if body.len() as u64 != *length || revision(&body) != *sha256 {
                    return Err(Error::Conflict);
                }
                let path = staging.resolve(sha256, false)?;
                if path.exists() {
                    if staging.read_bytes(sha256, *length).ok().as_deref() != Some(body.as_slice())
                    {
                        // Only the private copy is rebuilt; validated journal
                        // bytes remain authoritative after an interrupted flush.
                        staging.stage_bytes(sha256, &body)?;
                    }
                } else {
                    staging.stage_bytes(sha256, &body)?;
                }
                fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)?
                    .sync_all()?;
                staging.sync_directory("")?;
            }
        }
        let mut step = 0;
        for path in &touched {
            if let Some(Stamp::File { sha256, bytes }) = actual.get(path) {
                // A case-only destination can alias a source removed just above.
                if vault.resolve(path, false)?.exists() {
                    vault.remove_bytes_checked(path, sha256, *bytes)?;
                }
                step += 1;
                hook(step)?;
            }
        }
        let mut removed = touched
            .iter()
            .filter(|p| {
                self.before.get(*p) == Some(&Stamp::Directory)
                    && self.after.get(*p) != Some(&Stamp::Directory)
            })
            .cloned()
            .collect::<Vec<_>>();
        removed.sort_by_key(|p| std::cmp::Reverse(p.len()));
        for path in removed {
            if vault.transfer_inventory()?.contains_key(&path) {
                vault.remove_empty_directory_durable(&path)?;
            }
            step += 1;
            hook(step)?;
        }
        let mut created = touched
            .iter()
            .filter(|p| self.after.get(*p) == Some(&Stamp::Directory))
            .cloned()
            .collect::<Vec<_>>();
        created.sort_by_key(String::len);
        for path in created {
            if !vault.resolve(&path, false)?.exists() {
                vault.create_directory_durable(&path)?;
            }
            vault.validate_directory_spelling(&path)?;
            step += 1;
            hook(step)?;
        }
        for path in &touched {
            if let Some(Stamp::File { sha256, .. }) = self.after.get(path) {
                let body = bytes(sha256)?;
                // A separate stage preserves the immutable trash copy.
                staging.stage_bytes("publication", &body)?;
                vault.publish_staged(path, &staging, "publication", sha256)?;
                step += 1;
                hook(step)?;
            }
        }
        let actual = vault.transfer_inventory()?;
        if touched.iter().any(|p| actual.get(p) != self.after.get(p)) {
            return Err(Error::Conflict);
        }
        self.barrier(vault)
    }

    pub fn barrier(&self, vault: &Vault) -> Result<()> {
        let mut directories = BTreeSet::from([String::new()]);
        for path in self.changed_paths() {
            let mut parent = path.as_str();
            if self.after.get(&path) == Some(&Stamp::Directory) {
                directories.insert(path.clone());
            }
            while let Some((next, _)) = parent.rsplit_once('/') {
                directories.insert(next.to_owned());
                parent = next;
            }
        }
        for path in directories {
            if vault.resolve(&path, true)?.is_dir() {
                vault.sync_directory(&path)?;
            }
        }
        Ok(())
    }
}

fn private(vault: &Vault, id: &str) -> Result<std::path::PathBuf> {
    let mut path = vault.root().to_path_buf();
    for part in [".aether", "trash", &format!("sync-{id}")] {
        path.push(part);
        match fs::create_dir(&path) {
            Ok(()) => crate::durable::sync_directory(path.parent().ok_or(Error::Conflict)?)?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let metadata = fs::symlink_metadata(&path)?;
                if is_link(&path, &metadata) || !metadata.is_dir() {
                    return Err(Error::Conflict);
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(path)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MergeKind {
    New,
    Identical,
    Different,
    Incompatible,
    PotentiallyDeleted,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeEntry {
    pub source: String,
    pub target: String,
    pub kind: MergeKind,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePlan {
    pub from: String,
    pub to: String,
    pub entries: Vec<MergeEntry>,
    pub snapshot: Tree,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeChoice {
    pub source: String,
    pub take_source: bool,
}
pub struct PreparedMerge {
    pub prepared: Prepared,
    pub renames: Vec<(String, String)>,
}

impl MergePlan {
    pub fn token(&self) -> Result<String> {
        Ok(revision(
            &serde_json::to_vec(self).map_err(|_| Error::Conflict)?,
        ))
    }
    /// Simulate only explicitly selected entries in an isolated vault. The
    /// existing rename planner updates supported links there; originals are
    /// published later as one revision-checked namespace group.
    pub fn select(&self, vault: &Vault, choices: &[MergeChoice]) -> Result<PreparedMerge> {
        if self.snapshot != vault.transfer_inventory()? || choices.len() != self.entries.len() {
            return Err(Error::Conflict);
        }
        let choices = choices
            .iter()
            .map(|c| (c.source.as_str(), c.take_source))
            .collect::<BTreeMap<_, _>>();
        if choices.len() != self.entries.len()
            || self.entries.iter().any(|e| {
                !choices.contains_key(e.source.as_str())
                    || (choices[e.source.as_str()] && e.kind == MergeKind::Incompatible)
            })
        {
            return Err(Error::Conflict);
        }
        if !choices.values().any(|take| *take) {
            return Err(Error::InvalidPath(
                "Не выбраны файлы для объединения.".into(),
            ));
        }
        if self
            .entries
            .iter()
            .any(|e| choices[e.source.as_str()] && e.kind == MergeKind::PotentiallyDeleted)
        {
            return Err(Error::InvalidPath("Сначала восстановите отсутствующий файл назначения или завершите его удаление обменом с сервером, затем обновите предпросмотр.".into()));
        }
        let temporary = tempfile::tempdir()?;
        let simulation = Vault::open(temporary.path())?;
        let mut directories = self
            .snapshot
            .iter()
            .filter(|(_, s)| **s == Stamp::Directory)
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>();
        directories.sort_by_key(String::len);
        for path in &directories {
            simulation.create_directory(path)?;
        }
        let mut total = 0u64;
        for (path, stamp) in &self.snapshot {
            if let Stamp::File { sha256, bytes } = stamp {
                total = total.checked_add(*bytes).ok_or(Error::Conflict)?;
                if total > 512 * 1024 * 1024 {
                    return Err(Error::InvalidPath(
                        "Хранилище превышает лимит предпросмотра объединения: 512 МиБ.".into(),
                    ));
                }
                let body = vault.read_bytes(path, *bytes)?;
                if revision(&body) != *sha256 {
                    return Err(Error::Conflict);
                }
                simulation.stage_bytes(path, &body)?;
            }
        }
        let selected = self
            .entries
            .iter()
            .filter(|e| choices[e.source.as_str()])
            .collect::<Vec<_>>();
        let mut create_dirs = selected
            .iter()
            .filter(|e| self.snapshot.get(&e.source) == Some(&Stamp::Directory))
            .collect::<Vec<_>>();
        create_dirs.sort_by_key(|e| e.target.len());
        for entry in create_dirs {
            if !simulation.resolve(&entry.target, false)?.exists() {
                simulation.create_directory(&entry.target)?;
            }
        }
        let mut renames = Vec::new();
        for entry in selected
            .iter()
            .filter(|e| matches!(self.snapshot.get(&e.source), Some(Stamp::File { .. })))
        {
            // Selecting a file does not implicitly select a missing parent.
            if !simulation
                .resolve(&entry.target, false)?
                .parent()
                .is_some_and(|p| p.is_dir())
            {
                return Err(Error::InvalidPath(
                    "Выберите также родительскую папку.".into(),
                ));
            }
            let existing = self.snapshot.contains_key(&entry.target);
            let current = simulation.read_bytes(&entry.source, 64 * 1024 * 1024)?;
            let hash = revision(&current);
            let plan = if existing {
                crate::renaming::Plan::prepare_replacing(
                    &simulation,
                    &entry.source,
                    &entry.target,
                    &hash,
                )
            } else {
                crate::renaming::Plan::prepare(&simulation, &entry.source, &entry.target, &hash)
            };
            match plan {
                Ok(plan) => {
                    if existing {
                        let prepared = plan.exchange_group(&simulation)?;
                        prepared.group.apply(
                            &simulation,
                            &revision(entry.source.as_bytes())[..32],
                            &|h| prepared.objects.get(h).cloned().ok_or(Error::Conflict),
                            &mut |_| Ok(()),
                        )?;
                    } else {
                        plan.apply(&simulation)?;
                    }
                }
                Err(Error::InvalidPath(_)) => {
                    // Opaque ordinary files have no supported editor/link target.
                    if let Some(Stamp::File { sha256, bytes }) =
                        simulation.transfer_inventory()?.get(&entry.target)
                    {
                        simulation.remove_bytes_checked(&entry.target, sha256, *bytes)?;
                    }
                    simulation.remove_bytes_checked(&entry.source, &hash, 64 * 1024 * 1024)?;
                    simulation.stage_bytes(&entry.target, &current)?;
                }
                Err(error) => return Err(error),
            }
            if !existing {
                renames.push((entry.source.clone(), entry.target.clone()));
            }
        }
        directories.sort_by_key(|p| std::cmp::Reverse(p.len()));
        for path in directories
            .into_iter()
            .filter(|p| p == &self.from || choices.get(p.as_str()) == Some(&true))
        {
            if fs::read_dir(simulation.resolve(&path, false)?)?
                .next()
                .is_none()
            {
                simulation.remove_empty_directory_durable(&path)?;
            }
        }
        let after = simulation.transfer_inventory()?;
        let mut objects = BTreeMap::new();
        for (path, stamp) in &after {
            if self.snapshot.get(path) != Some(stamp) {
                if let Stamp::File { sha256, bytes } = stamp {
                    objects.insert(sha256.clone(), simulation.read_bytes(path, *bytes)?);
                }
            }
        }
        let prepared = Group::capture(vault, self.snapshot.clone(), after, &objects)?;
        if vault.transfer_inventory()? != self.snapshot {
            return Err(Error::Conflict);
        }
        Ok(PreparedMerge { prepared, renames })
    }
}

/// A read-only preview. Applying requires an explicit per-entry selection and a
/// fresh snapshot check; missing baseline paths are never inferred as deletions.
pub fn plan_merge(
    vault: &Vault,
    from: &str,
    to: &str,
    baseline: Option<&Tree>,
) -> Result<MergePlan> {
    vault.resolve(from, false)?;
    vault.resolve(to, false)?;
    if from == to || from.starts_with(&format!("{to}/")) || to.starts_with(&format!("{from}/")) {
        return Err(Error::Conflict);
    }
    let snapshot = vault.transfer_inventory()?;
    if snapshot.get(from) != Some(&Stamp::Directory) || snapshot.get(to) != Some(&Stamp::Directory)
    {
        return Err(Error::Conflict);
    }
    let prefix = format!("{from}/");
    let mut entries = Vec::new();
    for (source, stamp) in snapshot.iter().filter(|(p, _)| p.starts_with(&prefix)) {
        let target = format!("{to}/{}", &source[prefix.len()..]);
        let kind = match snapshot.get(&target) {
            None => {
                if baseline.is_some_and(|b| b.contains_key(&target)) {
                    MergeKind::PotentiallyDeleted
                } else {
                    MergeKind::New
                }
            }
            Some(other) if other == stamp => MergeKind::Identical,
            Some(Stamp::Directory) if matches!(stamp, Stamp::File { .. }) => {
                MergeKind::Incompatible
            }
            Some(Stamp::File { .. }) if *stamp == Stamp::Directory => MergeKind::Incompatible,
            Some(_) => MergeKind::Different,
        };
        entries.push(MergeEntry {
            source: source.clone(),
            target,
            kind,
        });
    }
    Ok(MergePlan {
        from: from.to_owned(),
        to: to.to_owned(),
        entries,
        snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_only_folder_rename_and_undo_preserve_binary_empty_folders_and_links() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let vault = Vault::open(temporary.path())?;
        vault.create_directory("Folder")?;
        vault.create_directory("Folder/Empty")?;
        vault.create_note("Folder/Note.md", "# Heading\nbody ^block\n")?;
        vault.create_note(
            "Ref.md",
            "[[Folder/Note#Heading|shown]]\n[md](Folder/Note.md#^block)\n![[Folder/image.png]]\n",
        )?;
        fs::write(vault.resolve("Folder/image.png", false)?, b"binary")?;
        let before = vault.transfer_inventory()?;
        crate::renaming::Plan::prepare_directory(&vault, "Folder", "folder")?.apply(&vault)?;
        assert!(vault.transfer_inventory()?.contains_key("folder/Empty"));
        assert!(vault
            .read_note("Ref.md")?
            .content
            .contains("[[folder/Note#Heading|shown]]"));
        assert!(vault
            .read_note("Ref.md")?
            .content
            .contains("![[folder/image.png]]"));
        let state = crate::renaming::state(&vault, &[])?.ok_or(Error::Conflict)?;
        crate::renaming::undo(&vault, &state.id, false)?;
        assert_eq!(vault.transfer_inventory()?, before);
        Ok(())
    }

    #[test]
    fn namespace_preflight_rejects_a_changed_link_note_before_any_removal() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let vault = Vault::open(temporary.path())?;
        let note = vault.create_note("A.md", "original")?;
        vault.create_note("Ref.md", "[[A]]")?;
        let plan = crate::renaming::Plan::prepare(&vault, "A.md", "B.md", &note.revision)?;
        let prepared = plan.exchange_group(&vault)?;
        let reference = vault.read_note("Ref.md")?;
        vault.save_note("Ref.md", "local text", &reference.revision)?;
        let current = vault.transfer_inventory()?;
        assert!(prepared.group.check(&vault).is_err());
        assert!(prepared
            .group
            .apply(
                &vault,
                &"1".repeat(32),
                &|h| prepared.objects.get(h).cloned().ok_or(Error::Conflict),
                &mut |_| Ok(())
            )
            .is_err());
        assert_eq!(vault.transfer_inventory()?, current);
        Ok(())
    }

    #[test]
    fn merge_preview_classifies_without_writing_originals_or_guessing_deletion() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let vault = Vault::open(temporary.path())?;
        vault.create_directory("A")?;
        vault.create_directory("B")?;
        for (path, body) in [
            ("A/new.md", "new"),
            ("A/same.md", "same"),
            ("B/same.md", "same"),
            ("A/diff.md", "left"),
            ("B/diff.md", "right"),
            ("A/type.md", "file"),
        ] {
            vault.create_note(path, body)?;
        }
        vault.create_directory("B/type.md")?;
        let before = vault.transfer_inventory()?;
        let plan = plan_merge(&vault, "A", "B", None)?;
        assert_eq!(
            plan.entries
                .iter()
                .find(|e| e.source == "A/new.md")
                .map(|e| &e.kind),
            Some(&MergeKind::New)
        );
        assert_eq!(
            plan.entries
                .iter()
                .find(|e| e.source == "A/same.md")
                .map(|e| &e.kind),
            Some(&MergeKind::Identical)
        );
        assert_eq!(
            plan.entries
                .iter()
                .find(|e| e.source == "A/diff.md")
                .map(|e| &e.kind),
            Some(&MergeKind::Different)
        );
        assert_eq!(
            plan.entries
                .iter()
                .find(|e| e.source == "A/type.md")
                .map(|e| &e.kind),
            Some(&MergeKind::Incompatible)
        );
        assert_eq!(before, vault.transfer_inventory()?);
        let mut baseline = before.clone();
        baseline.insert("B/new.md".into(), Stamp::Directory);
        assert_eq!(
            plan_merge(&vault, "A", "B", Some(&baseline))?
                .entries
                .iter()
                .find(|e| e.source == "A/new.md")
                .map(|e| &e.kind),
            Some(&MergeKind::PotentiallyDeleted)
        );
        let blocked = plan_merge(&vault, "A", "B", Some(&baseline))?;
        let choices = blocked
            .entries
            .iter()
            .map(|e| MergeChoice {
                source: e.source.clone(),
                take_source: e.kind == MergeKind::PotentiallyDeleted,
            })
            .collect::<Vec<_>>();
        assert!(blocked.select(&vault, &choices).is_err());
        assert_eq!(before, vault.transfer_inventory()?);
        Ok(())
    }

    #[test]
    fn merge_selection_is_explicit_updates_links_and_retains_replaced_content() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let vault = Vault::open(temporary.path())?;
        vault.create_directory("Source")?;
        vault.create_directory("Target")?;
        vault.create_directory("Source/Empty")?;
        vault.create_note("Source/New.md", "new")?;
        vault.create_note("Source/Replace.md", "selected version")?;
        vault.create_note(
            "Target/Replace.md",
            "---\naliases: [Former]\n---\ndisplaced version",
        )?;
        vault.create_note(
            "Ref.md",
            "[[Source/New|name]]\n[md](Source/Replace.md#Heading)\n[[Former#Heading|alias]]",
        )?;
        let plan = plan_merge(&vault, "Source", "Target", None)?;
        let keep = plan
            .entries
            .iter()
            .map(|e| MergeChoice {
                source: e.source.clone(),
                take_source: false,
            })
            .collect::<Vec<_>>();
        assert!(plan.select(&vault, &keep).is_err());
        let choices = plan
            .entries
            .iter()
            .map(|e| MergeChoice {
                source: e.source.clone(),
                take_source: e.source != "Source/Empty",
            })
            .collect::<Vec<_>>();
        let selected = plan.select(&vault, &choices)?;
        assert!(vault
            .read_note("Target/Replace.md")?
            .content
            .contains("displaced version"));
        assert!(selected
            .prepared
            .objects
            .contains_key(&revision(b"---\naliases: [Former]\n---\ndisplaced version")));
        assert_eq!(
            selected.renames,
            vec![("Source/New.md".into(), "Target/New.md".into())]
        );
        selected.prepared.group.apply(
            &vault,
            &"2".repeat(32),
            &|h| {
                selected
                    .prepared
                    .objects
                    .get(h)
                    .cloned()
                    .ok_or(Error::Conflict)
            },
            &mut |_| Ok(()),
        )?;
        assert_eq!(
            vault.read_note("Target/Replace.md")?.content,
            "selected version"
        );
        assert!(vault.resolve("Source/Empty", false)?.is_dir());
        assert!(vault
            .read_note("Ref.md")?
            .content
            .contains("[[Target/New|name]]"));
        assert!(vault
            .read_note("Ref.md")?
            .content
            .contains("[[Replace#Heading|alias]]"));
        Ok(())
    }
}
