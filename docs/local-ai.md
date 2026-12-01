# Local AI assistant

The optional `ansible/local-ai.yml` playbook manages one CPU-only `llama-server`
container independently of `site.yml`. It needs the existing Docker Engine and
Compose plugin. Ansible pins the image digest and verifies the selected GGUF
download before use. The model stays in `/opt/homelab-local-ai/models` across
container replacements. The container has no Docker socket or host tools.

On the existing homelab, from `ansible/`, apply the private Caddy route
and its dedicated Docker network, then the model, then local DNS:

```sh
ansible-playbook site.yml --tags caddy-config --ask-vault-pass -K &&
ansible-playbook local-ai.yml --ask-vault-pass -K &&
ansible-playbook site.yml --tags pihole-dns --ask-vault-pass -K
```

`-K` asks for the privilege-escalation password. With `ansible_become_method=su`
this is normally the homelab root password, separate from the Vault password.

The homelab inventory selects Qwen3-1.7B Q4_K_M (1.28 GB download) for faster
CPU inference. On an existing install, rerun only `local-ai.yml` to switch.
The original Qwen3-4B weights stay on disk; to switch back persistently, set
`local_ai_model: qwen3-4b` in host inventory and rerun that playbook. Both
models use the same `assistant` API alias, with only one model loaded at a time.

The selected model loads once at startup. After one hour idle the server unloads
the model; the next chat request wakes it. The 16 GiB container limit is a
ceiling, not a reservation. The defaults use one slot, 4096 tokens of context,
four inference threads and reduced CPU weight under contention. Override
`local_ai_*` variables from `roles/local_ai/defaults/main.yml` in inventory.
To disable startup and stop only this stack while retaining the download:

```sh
ansible-playbook local-ai.yml --ask-vault-pass -K -e local_ai_enabled=false
```

## Chat on home Wi-Fi

Open **https://ai.mathijs.se/** on a phone or laptop using Pi-hole for DNS.
It should resolve to `192.168.68.111`, like `lab.mathijs.se`. If a phone uses
an external secure DNS resolver, select the Wi-Fi network's DNS instead.
Caddy handles trusted HTTPS via the existing Cloudflare DNS challenge and
checks the connecting peer against the Home Tools allowlist (`192.168.68.0/24`)
before forwarding either browser or API traffic. No public DNS record or port
forward is required. The model container publishes no host port on this host.

For terminal chat use the [aichat client](https://github.com/sigoden/aichat).
Add this entry to its `clients` list in `~/.config/aichat/config.yaml`:

```yaml
clients:
  - type: openai-compatible
    name: homelab
    api_base: https://ai.mathijs.se/v1
    models:
      - name: assistant
        max_input_tokens: 4096
```

Run `aichat -m homelab:assistant` for an interactive chat. The same API can
serve a future skills harness.

## Future voice and home control

The model is the conversation component, not the home controller. A later
[Home Assistant Assist](https://www.home-assistant.io/voice_control/) setup
could take audio from a microphone satellite, transcribe it, and speak the
reply. Route known device commands directly to Home Assistant intents so
“turn off the kitchen lights” can work even while the model sleeps. Pair IKEA
devices with Home Assistant when needed and expose only the intended controls.
For open-ended questions, a conversation integration could call this model;
live Google results would need a separate search integration. With Home
Assistant on the allowed LAN, use the same HTTPS API. This deployment
does not install Home Assistant, capture audio, search the web or pair devices.

## Verify on the host

Check `systemctl status homelab-local-ai` and `journalctl -u homelab-local-ai`.
Compare time to first output on the first chat after sleep and on a follow-up.
Use `docker stats --no-stream` to compare memory while answering and after
the idle interval with clients closed. Repeat a question during a Valheim
session to assess gameplay contention. For a shorter sleep/wake test set
`local_ai_idle_seconds` to `60` and reapply the playbook; restore it afterwards.
