"""Ansible-rendered wildcard fallback: TLS, real 404s, and private-route isolation."""
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import ssl
import subprocess
import tempfile
from threading import Thread
import time
import unittest

import yaml
import test_home_tools

ROLE = test_home_tools.ROLE


class ProxyFallbackTests(unittest.TestCase):
    render = test_home_tools.HomeToolsDnsTests.render

    def test_check_mode_handles_a_not_yet_installed_asset_directory(self):
        tasks = yaml.safe_load((ROLE / "tasks/main.yml").read_text())
        install = next(task for task in tasks if task["name"] == "Install standalone static error pages")
        for task in install["block"]:
            for module in ["ansible.builtin.file", "ansible.builtin.copy"]:
                if module in task:
                    task[module]["owner"] = str(os.getuid())
                    task[module]["group"] = str(os.getgid())
            if "ansible.builtin.copy" in task:
                task["ansible.builtin.copy"]["src"] = str(ROLE / "files/errors/{{ item }}")
        with tempfile.TemporaryDirectory(prefix="fallback-check-", dir="/tmp/opencode" if Path("/tmp/opencode").is_dir() else None) as directory:
            root = Path(directory)
            play = root / "play.yml"
            play.write_text(yaml.safe_dump([{
                "hosts": "localhost", "gather_facts": False,
                "vars": {"compose_project_dir": str(root), "compose_not_found_domain": "mathijs.se"},
                "tasks": [install],
            }]))
            result = subprocess.run(["ansible-playbook", "-i", "localhost,", "-c", "local", str(play), "--check"],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertFalse((root / "errors").exists())

    def test_opt_in_adds_only_static_readonly_mount_and_wildcard_tls(self):
        original, original_source = self.render(None, with_caddy=True, compose_private_tls_enabled=True)
        rendered, source = self.render(None, with_caddy=True, compose_private_tls_enabled=True,
                                       compose_not_found_domain="mathijs.se")
        self.assertNotIn("https://*.mathijs.se", original_source)
        self.assertIn("https://*.mathijs.se", source)
        fallback = source.split("https://*.mathijs.se", 1)[1]
        self.assertIn("dns cloudflare {env.CF_API_TOKEN}", fallback)
        self.assertNotIn("reverse_proxy", fallback)
        self.assertIn("status 404", fallback)
        self.assertIn("Content-Security-Policy", fallback)
        self.assertEqual(rendered["services"]["proxy"]["volumes"].pop(1),
                         "./errors:/srv/homelab-errors:ro")
        self.assertEqual(rendered, original)
        for name in ["lab.mathijs.se", "pihole.mathijs.se", "photos.mathijs.se", "8787", "token"]:
            self.assertNotIn(name, (ROLE / "files/errors/404.html").read_text())
        tasks = yaml.safe_load((ROLE / "tasks/main.yml").read_text())
        selected = [task for task in tasks if "caddy-config" in task.get("tags", [])]
        apply = next(task["community.docker.docker_compose_v2"] for task in selected
                     if "community.docker.docker_compose_v2" in task)
        self.assertEqual(apply["services"], ["proxy"])
        self.assertFalse(apply["dependencies"])
        self.assertEqual(apply["pull"], "never")
        self.assertEqual(apply["build"], "never")
        self.assertFalse(any(task["name"] == "Start homelab stack" for task in selected))

    def test_fallback_requires_explicit_valid_domain_and_dns01(self):
        tasks = yaml.safe_load((ROLE / "tasks/main.yml").read_text())
        validation = next(task for task in tasks if task["name"] == "Validate the opt-in public static subdomain fallback")
        for domain, tls, success in [
            ("mathijs.se", True, True), ("mathijs.se", False, False),
            ("*", True, False), ("mathijs.se {\n respond secret\n}", True, False),
        ]:
            with self.subTest(domain=domain, tls=tls), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "play.yml"
                path.write_text(yaml.safe_dump([{
                    "hosts": "localhost", "gather_facts": False,
                    "vars": {"compose_not_found_domain": domain, "compose_private_tls_enabled": tls},
                    "tasks": [validation],
                }]))
                result = subprocess.run(["ansible-playbook", "-i", "localhost,", "-c", "local", str(path)],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)

    def test_real_tls_unknown_hosts_get_404_without_bypassing_private_routes(self):
        command = shlex.split(os.environ.get("CADDY_COMMAND", "caddy"))
        if not shutil.which(command[0]):
            self.skipTest("Install Cloudflare-enabled Caddy or set CADDY_COMMAND")
        _, source = self.render(None, with_caddy=True, compose_private_tls_enabled=True,
                                compose_not_found_domain="mathijs.se", compose_home_tools_enabled=True,
                                compose_immich_enabled=True, compose_local_ai_enabled=True,
                                compose_home_tools_allowed_networks=["127.0.0.2/32"])
        hits = []

        class Upstream(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.headers.get("Host"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"public website")

            def log_message(self, *_args):
                pass

        upstream = HTTPServer(("127.0.0.1", 0), Upstream)
        self.addCleanup(upstream.server_close)
        thread = Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(upstream.shutdown)
        with tempfile.TemporaryDirectory(prefix="fallback-", dir="/tmp/opencode" if Path("/tmp/opencode").is_dir() else None) as directory:
            root = Path(directory)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            environment = dict(os.environ, WEBSITE_DOMAIN=f"mathijs.se:{port}",
                WEBSITE_WWW_DOMAIN=f"www.mathijs.se:{port}", PIHOLE_DOMAIN=f"pihole.mathijs.se:{port}",
                HOME_TOOLS_DOMAIN=f"lab.mathijs.se:{port}", IMMICH_DOMAIN=f"photos.mathijs.se:{port}",
                PIHOLE_ALLOWED_NETWORKS="192.168.68.0/24", HOME_TOOLS_ALLOWED_NETWORKS="192.168.68.0/24",
                IMMICH_ALLOWED_NETWORKS="192.168.68.0/24", HOME_TOOLS_UPSTREAM=f"127.0.0.1:{upstream.server_port}",
                CF_API_TOKEN="a" * 40)
            config = root / "Caddyfile"
            config.write_text(source)
            adapted = subprocess.run(command + ["adapt", "--adapter", "caddyfile", "--config", str(config), "--validate"],
                                     env=environment, capture_output=True, text=True)
            self.assertEqual(adapted.returncode, 0, adapted.stderr)
            policies = json.loads(adapted.stdout)["apps"]["tls"]["automation"]["policies"]
            self.assertTrue(any("*.mathijs.se" in policy.get("subjects", []) for policy in policies))
            cert, key = root / "cert.pem", root / "key.pem"
            result = subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(key), "-out", str(cert), "-days", "1", "-subj", "/CN=mathijs.se",
                "-addext", "subjectAltName=DNS:mathijs.se,DNS:*.mathijs.se"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            fixture = re.sub(r"\ttls \{.*?\n\t\}", f"\ttls {cert} {key}", source, flags=re.S)
            fixture = fixture.replace("https://*.mathijs.se", f"https://*.mathijs.se:{port}")
            fixture = fixture.replace("https://ai.mathijs.se", f"https://ai.mathijs.se:{port}")
            fixture = re.sub(r"^([^ \t#\n].* \{)\n", r"\1\n\tbind 127.0.0.1\n", fixture, flags=re.M)
            for backend in ["website:80", "pihole:80", "homelab-immich:2283", "assistant:8080"]:
                fixture = fixture.replace(f"reverse_proxy {backend}", "reverse_proxy {$HOME_TOOLS_UPSTREAM}")
            shutil.copytree(ROLE / "files/errors", root / "errors")
            fixture = fixture.replace("/srv/homelab-errors", str(root / "errors"))
            config.write_text("{\n admin off\n auto_https off\n persist_config off\n}\n" + fixture)
            context = ssl.create_default_context(cafile=str(cert))
            with (root / "caddy.log").open("w+") as log:
                process = subprocess.Popen(command + ["run", "--adapter", "caddyfile", "--config", str(config)],
                                           env=environment, stdout=log, stderr=log)
                try:
                    for attempt in range(100):
                        try:
                            with socket.create_connection(("127.0.0.1", port), timeout=.1):
                                break
                        except OSError:
                            if process.poll() is not None or attempt == 99:
                                log.seek(0)
                                self.fail(log.read())
                            time.sleep(.02)
                    for host, path, expected in [
                        ("homelab.mathijs.se", "/", 404), ("unknown.mathijs.se", "/api/action", 404),
                        ("unknown.mathijs.se", "/404.css", 200), ("www.mathijs.se", "/", 200),
                        ("mathijs.se", "/", 200), ("lab.mathijs.se", "/homelab", 403),
                        ("pihole.mathijs.se", "/admin/", 403), ("photos.mathijs.se", "/", 403),
                        ("ai.mathijs.se", "/v1/models", 403), ("ai.mathijs.se", "/", 200),
                    ]:
                        with self.subTest(host=host, path=path):
                            before = len(hits)
                            source_ip = "127.0.0.2" if host == "ai.mathijs.se" and expected == 200 else "127.0.0.1"
                            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3,
                                                                    source_address=(source_ip, 0))
                            connection.connect()
                            connection.sock = context.wrap_socket(connection.sock, server_hostname=host)
                            connection.request("GET", path, headers={"Host": host, "X-Forwarded-For": "192.168.68.42"})
                            response = connection.getresponse()
                            body = response.read()
                            connection.close()
                            self.assertEqual(response.status, expected, body)
                            if expected == 404:
                                self.assertIn(b"Nothing here.", body)
                                self.assertEqual(len(hits), before)
                            if expected == 403:
                                self.assertEqual(len(hits), before)
                            if path == "/404.css":
                                self.assertIn("text/css", response.getheader("Content-Type"))
                finally:
                    process.terminate()
                    process.wait(timeout=5)
