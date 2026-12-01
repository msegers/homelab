fn main() -> anyhow::Result<()> {
    homelab_valheim::updates::run(std::path::Path::new(homelab_valheim::updates::CACHE))
}
