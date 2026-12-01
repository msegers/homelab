//! Nightly metadata-only registry checks. No pulls, container exec, or mutations.
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, path::Path};

pub const CACHE: &str = "/var/lib/homelab-updates/checks.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Check {
    pub checked_at: Option<DateTime<Utc>>,
    pub status: String,
    pub target: Option<String>,
    #[serde(default)]
    pub reason: String,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    image: String,
    check: Check,
}

// Explicit supported update channels. Database upgrades need compatibility review.
fn target(image: &str) -> Option<&'static str> {
    let repository = image
        .split('@')
        .next()?
        .rsplit_once(':')
        .map_or(image.split('@').next()?, |(repository, _)| repository);
    match repository.trim_start_matches("docker.io/") {
        "pihole/pihole" => Some("pihole/pihole:latest"),
        "ghcr.io/ggml-org/llama.cpp" => Some("ghcr.io/ggml-org/llama.cpp:server"),
        "ghcr.io/immich-app/immich-server" => Some("ghcr.io/immich-app/immich-server:release"),
        "ghcr.io/immich-app/immich-machine-learning" => {
            Some("ghcr.io/immich-app/immich-machine-learning:release")
        }
        "valkey/valkey" => Some("valkey/valkey:9"),
        "caddy" => Some("caddy:2-alpine"),
        "ghcr.io/community-valheim-tools/valheim-server" => {
            Some("ghcr.io/community-valheim-tools/valheim-server:latest")
        }
        _ => None,
    }
}

fn current(check: &Check, now: DateTime<Utc>) -> bool {
    check.checked_at.is_some_and(|checked_at| {
        let age = now.signed_duration_since(checked_at).num_seconds();
        checked_at <= now && (0..=36 * 3600).contains(&age)
    })
}

pub fn attach(services: &mut [crate::metrics::Service]) {
    attach_from(services, Path::new(CACHE), Utc::now());
}

fn attach_from(services: &mut [crate::metrics::Service], path: &Path, now: DateTime<Utc>) {
    let entries = fs::read(path)
        .ok()
        .filter(|data| data.len() <= 512 * 1024)
        .and_then(|data| serde_json::from_slice::<BTreeMap<String, Entry>>(&data).ok())
        .unwrap_or_default();
    for service in services {
        let mut check = entries
            .get(&service.id)
            .filter(|entry| entry.image == service.image)
            .map(|entry| entry.check.clone())
            .unwrap_or_else(|| Check {
                checked_at: None,
                status: "not_checked".into(),
                target: target(&service.image).map(str::to_owned),
                reason: "No result for this container/image yet. The timer may not have run."
                    .into(),
            });
        if !current(&check, now) {
            if check.checked_at.is_some() {
                check.status = "stale".into();
                check.reason =
                    "The last result is older than 36 hours or has a future timestamp.".into();
            } else {
                check.status = "not_checked".into();
                check.reason =
                    "No dated result for this container/image yet. The timer may not have run."
                        .into();
            }
        }
        if check.target.is_none() {
            check.status = "unsupported".into();
            check.reason =
                "No supported update channel for this image. Manual version review required."
                    .into();
        }
        service.update = Some(check);
    }
}

// `docker manifest inspect --verbose` returns one object or a multi-platform array.
// Match the selected platform's image CONFIG digest to the running image ID, not
// a manifest-list digest (those represent different objects).
fn remote_config(value: &Value, os: &str, arch: &str, variant: &str) -> Option<String> {
    let manifests = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(value));
    let matches: Vec<_> = manifests
        .iter()
        .filter(|manifest| {
            let platform = &manifest["Descriptor"]["platform"];
            platform["os"].as_str() == Some(os)
                && platform["architecture"].as_str() == Some(arch)
                && platform["variant"].as_str().unwrap_or("") == variant
        })
        .collect();
    if matches.len() != 1 {
        return None;
    }
    let manifest = matches[0];
    manifest["SchemaV2Manifest"]["config"]["digest"]
        .as_str()
        .or_else(|| manifest["OCIManifest"]["config"]["digest"].as_str())
        .filter(|digest| digest.starts_with("sha256:") && digest.len() == 71)
        .map(str::to_owned)
}

fn check_container(
    id: &str,
    target: &str,
    docker: &mut impl FnMut(&[&str]) -> Result<String>,
) -> Result<bool> {
    ensure!(
        !id.is_empty() && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid container ID"
    );
    let local = docker(&["container", "inspect", "--format", "{{.Image}}", id])
        .context("Cannot read the running container image")?;
    let local = local.trim();
    ensure!(
        local.starts_with("sha256:") && local.len() == 71,
        "Invalid image ID"
    );
    let platform = docker(&[
        "image",
        "inspect",
        "--format",
        "{{.Os}}/{{.Architecture}}/{{.Variant}}\n{{json .RepoDigests}}",
        local,
    ])
    .context("Cannot read the image platform")?;
    let mut metadata = platform.trim().lines();
    let parts: Vec<_> = metadata.next().unwrap_or("").split('/').collect();
    ensure!(parts.len() == 3, "Invalid platform");
    let repo_digests: Vec<String> = match metadata.next().unwrap_or("[]") {
        "null" => Vec::new(),
        text => serde_json::from_str(text).context("Cannot read image repository digests")?,
    };
    let remote: Value = serde_json::from_str(
        &docker(&["manifest", "inspect", "--verbose", target]).context(
            "Registry metadata unavailable (network, authentication, rate limit or timeout)",
        )?,
    )
    .context("Registry returned an unreadable manifest")?;
    let remote_config = remote_config(&remote, parts[0], parts[1], parts[2])
        .context("Unsupported registry manifest/platform")?;
    if remote_config == local {
        return Ok(true);
    }
    // Classic Docker image IDs are config digests; containerd-backed stores may
    // identify an image by its manifest/index instead. Resolve the running
    // image's immutable RepoDigest to a platform config, never its mutable tag.
    let repository = target
        .rsplit_once(':')
        .context("Invalid tracked channel")?
        .0;
    let normalize = |repository: &str| {
        let repository = repository.strip_prefix("docker.io/").unwrap_or(repository);
        repository
            .strip_prefix("library/")
            .unwrap_or(repository)
            .to_owned()
    };
    let running_ref = repo_digests.iter().find_map(|reference| {
        let (repo, digest) = reference.split_once('@')?;
        (normalize(repo) == normalize(repository)
            && digest
                .strip_prefix("sha256:")
                .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|c| c.is_ascii_hexdigit())))
        .then(|| format!("{repository}@{digest}"))
    });
    if let Some(running_ref) = running_ref {
        let manifest: Value = serde_json::from_str(
            &docker(&["manifest", "inspect", "--verbose", &running_ref])
                .context("Cannot verify the running image's immutable manifest")?,
        )
        .context("Cannot read the running image's immutable manifest")?;
        let running_config = self::remote_config(&manifest, parts[0], parts[1], parts[2])
            .context("Unsupported running image manifest/platform")?;
        return Ok(running_config == remote_config);
    }
    // Untagged/custom local images have no registry identity to resolve.
    Ok(false)
}

pub fn run(path: &Path) -> Result<()> {
    run_with(path, crate::metrics::docker)
}

fn run_with(path: &Path, mut docker: impl FnMut(&[&str]) -> Result<String>) -> Result<()> {
    let text = docker(&["ps", "--all", "--no-trunc", "--format", "{{json .}}"])?;
    let mut entries = BTreeMap::new();
    for line in text.lines().filter(|line| !line.is_empty()) {
        ensure!(entries.len() < 64, "Too many containers");
        let value: Value = serde_json::from_str(line)?;
        let id = value["ID"].as_str().context("Missing container ID")?;
        let image = value["Image"].as_str().context("Missing image")?;
        let target = target(image);
        let (status, reason) = match target.map(|target| check_container(id, target, &mut docker)) {
            Some(Ok(true)) => (
                "current",
                "Running image matches the tracked release channel.".into(),
            ),
            Some(Ok(false)) => (
                "available",
                "The tracked release channel has a different image.".into(),
            ),
            Some(Err(error)) => ("unknown", error.to_string()),
            None => (
                "unsupported",
                "No supported update channel. Manual version review required.".into(),
            ),
        };
        if let Some(target) = target {
            eprintln!("{target}: {status} — {reason}");
        }
        entries.insert(
            id.to_owned(),
            Entry {
                image: image.to_owned(),
                check: Check {
                    checked_at: Some(Utc::now()),
                    status: status.into(),
                    target: target.map(str::to_owned),
                    reason,
                },
            },
        );
    }
    let parent = path.parent().context("Missing cache directory")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut temporary, &entries)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channels_are_explicit_and_databases_are_not_automatically_upgraded() {
        assert_eq!(target("pihole/pihole:latest"), Some("pihole/pihole:latest"));
        assert_eq!(
            target("docker.io/valkey/valkey:9@sha256:abc"),
            Some("valkey/valkey:9")
        );
        assert_eq!(target("ghcr.io/immich-app/postgres:14-vectorchord"), None);
        assert_eq!(target("homelab-caddy-cloudflare:2"), None);
        assert_eq!(target("untrusted.example/pihole/pihole:latest"), None);
    }

    #[test]
    fn compare_platform_config_not_index_digest_and_fail_closed() {
        let digest = format!("sha256:{}", "a".repeat(64));
        let manifest = serde_json::json!({
            "Descriptor": {"platform": {"os": "linux", "architecture": "amd64"}},
            "SchemaV2Manifest": {"config": {"digest": digest}}
        });
        assert_eq!(
            remote_config(&manifest, "linux", "amd64", ""),
            Some(digest.clone())
        );
        assert_eq!(remote_config(&manifest, "linux", "arm64", ""), None);
        assert_eq!(
            remote_config(
                &serde_json::json!([manifest.clone(), manifest]),
                "linux",
                "amd64",
                ""
            ),
            None
        );
    }

    #[test]
    fn stale_and_future_checks_never_get_a_checkmark() {
        let now = Utc::now();
        let mut check = Check {
            checked_at: Some(now),
            status: "current".into(),
            target: None,
            reason: String::new(),
        };
        assert!(current(&check, now));
        check.checked_at = Some(now - chrono::Duration::hours(37));
        assert!(!current(&check, now));
        check.checked_at = Some(now + chrono::Duration::hours(1));
        assert!(!current(&check, now));
    }

    #[test]
    fn scanning_only_reads_metadata_and_keeps_registry_failures_unknown() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("checks.json");
        let digest = format!("sha256:{}", "a".repeat(64));
        let remote = serde_json::json!({
            "Descriptor": {"platform": {"os": "linux", "architecture": "amd64"}},
            "SchemaV2Manifest": {"config": {"digest": digest}},
        })
        .to_string();
        let mut calls = Vec::new();
        run_with(&path, |args| {
            calls.push(args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
            match args[0] {
                "ps" => Ok(concat!(
                    "{\"ID\":\"abc123\",\"Image\":\"pihole/pihole:latest\"}\n",
                    "{\"ID\":\"def456\",\"Image\":\"homelab-caddy-cloudflare:2\"}\n",
                    "{\"ID\":\"aaa111\",\"Image\":\"valkey/valkey:9\"}"
                )
                .into()),
                "container" => Ok(digest.clone()),
                "image" => Ok("linux/amd64/".into()),
                "manifest" if args[3] == "pihole/pihole:latest" => Ok(remote.clone()),
                "manifest" => anyhow::bail!("private registry error"),
                _ => panic!("Unexpected/mutating command: {args:?}"),
            }
        })
        .unwrap();
        let entries: BTreeMap<String, Entry> =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(entries["abc123"].check.status, "current");
        assert_eq!(entries["def456"].check.status, "unsupported");
        assert_eq!(entries["aaa111"].check.status, "unknown");
        assert_eq!(calls.len(), 7);
        assert!(
            !String::from_utf8(fs::read(&path).unwrap())
                .unwrap()
                .contains("private")
        );
        let before = fs::read(&path).unwrap();
        assert!(run_with(&path, |_| anyhow::bail!("Docker unavailable")).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn different_config_is_an_available_update_and_invalid_ids_never_reach_docker() {
        let digest = format!("sha256:{}", "a".repeat(64));
        let remote = serde_json::json!({
            "Descriptor": {"platform": {"os": "linux", "architecture": "amd64"}},
            "OCIManifest": {"config": {"digest": format!("sha256:{}", "b".repeat(64))}},
        })
        .to_string();
        assert!(
            !check_container("abc123", "pihole/pihole:latest", &mut |args| {
                Ok(match args[0] {
                    "container" => digest.clone(),
                    "image" => "linux/amd64/".into(),
                    "manifest" => remote.clone(),
                    _ => panic!("Unexpected command"),
                })
            })
            .unwrap()
        );
        assert!(
            check_container("--bad", "pihole/pihole:latest", &mut |_| {
                panic!("Invalid ID must not reach Docker")
            })
            .is_err()
        );
    }

    #[test]
    fn containerd_manifest_identity_is_not_mistaken_for_an_update() {
        let image_id = format!("sha256:{}", "b".repeat(64));
        let config = format!("sha256:{}", "a".repeat(64));
        let root_digest = format!("sha256:{}", "c".repeat(64));
        let manifest = serde_json::json!({
            "Descriptor": {"platform": {"os": "linux", "architecture": "amd64"}},
            "OCIManifest": {"config": {"digest": config}},
        })
        .to_string();
        let mut refs = Vec::new();
        assert!(check_container("abc123", "ghcr.io/community-valheim-tools/valheim-server:latest", &mut |args| {
            Ok(match args[0] {
                "container" => image_id.clone(),
                "image" => format!("linux/amd64/\n[\"ghcr.io/community-valheim-tools/valheim-server@{root_digest}\"]"),
                "manifest" => {
                    refs.push(args[3].to_owned());
                    manifest.clone()
                },
                _ => panic!("Unexpected/mutating command"),
            })
        }).unwrap());
        assert_eq!(
            refs,
            [
                "ghcr.io/community-valheim-tools/valheim-server:latest".to_owned(),
                format!("ghcr.io/community-valheim-tools/valheim-server@{root_digest}"),
            ]
        );
    }

    #[test]
    fn different_immutable_image_remains_available_and_foreign_repositories_are_not_queried() {
        let image_id = format!("sha256:{}", "b".repeat(64));
        let root_digest = format!("sha256:{}", "c".repeat(64));
        for foreign in [false, true] {
            let mut refs = Vec::new();
            assert!(!check_container("abc123", "pihole/pihole:latest", &mut |args| {
                Ok(match args[0] {
                    "container" => image_id.clone(),
                    "image" => {
                        let repository = if foreign { "untrusted.example/pihole/pihole" } else { "docker.io/pihole/pihole" };
                        format!("linux/amd64/\n[\"{repository}@{root_digest}\"]")
                    },
                    "manifest" => {
                        refs.push(args[3].to_owned());
                        let config = if args[3].contains('@') { "d" } else { "a" };
                        serde_json::json!({
                            "Descriptor": {"platform": {"os": "linux", "architecture": "amd64"}},
                            "OCIManifest": {"config": {"digest": format!("sha256:{}", config.repeat(64))}},
                        }).to_string()
                    },
                    _ => panic!("Unexpected/mutating command"),
                })
            }).unwrap());
            assert_eq!(refs.len(), if foreign { 1 } else { 2 });
            assert!(
                refs.iter()
                    .all(|reference| reference.starts_with("pihole/pihole"))
            );
        }
    }

    #[test]
    fn cached_checks_require_matching_container_image_and_fresh_timestamp() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("checks.json");
        let entries = BTreeMap::from([(
            "abc123",
            Entry {
                image: "pihole/pihole:latest".into(),
                check: Check {
                    checked_at: Some(Utc::now()),
                    status: "current".into(),
                    target: Some("pihole/pihole:latest".into()),
                    reason: String::new(),
                },
            },
        )]);
        fs::write(&path, serde_json::to_vec(&entries).unwrap()).unwrap();
        let service = || crate::metrics::Service {
            name: "test".into(),
            project: String::new(),
            component: String::new(),
            image: "pihole/pihole:latest".into(),
            id: "abc123".into(),
            state: "running".into(),
            status: "Up".into(),
            update: None,
            cpu: None,
            memory: None,
            network: None,
            block_io: None,
            pids: None,
        };
        let mut rows = vec![service()];
        attach_from(&mut rows, &path, Utc::now());
        assert_eq!(rows[0].update.as_ref().unwrap().status, "current");
        rows[0].image = "pihole/pihole:other".into();
        attach_from(&mut rows, &path, Utc::now());
        assert_eq!(rows[0].update.as_ref().unwrap().status, "not_checked");
        rows[0] = service();
        rows[0].id = "def456".into();
        attach_from(&mut rows, &path, Utc::now());
        assert_eq!(rows[0].update.as_ref().unwrap().status, "not_checked");
        rows[0] = service();
        attach_from(&mut rows, &path, Utc::now() + chrono::Duration::hours(37));
        assert_eq!(rows[0].update.as_ref().unwrap().status, "stale");
        let mut entries = entries;
        entries.get_mut("abc123").unwrap().check.checked_at = None;
        fs::write(&path, serde_json::to_vec(&entries).unwrap()).unwrap();
        attach_from(&mut rows, &path, Utc::now());
        assert_eq!(rows[0].update.as_ref().unwrap().status, "not_checked");
        fs::write(&path, "broken").unwrap();
        attach_from(&mut rows, &path, Utc::now());
        assert_eq!(rows[0].update.as_ref().unwrap().status, "not_checked");
    }
}
