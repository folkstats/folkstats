"""Read-only rehearsal check. Inspect archive members without extracting them."""
import io
import json
import re
import sys
import tarfile
from pathlib import Path

# Keep these signatures specific. Public adapters legitimately reference
# Google Cloud, Cloudflare, Polar, Stripe and the workspace identity.
PRIVATE_PATH = re.compile(
    r"(?:^|/)(?:(?:src|dist|dashboard)/cloud|db/(?:cloud|cloud-workspace|closure|"
    r"operator|search-directory|search-workspace)-migrations|scripts/cloud|"
    r"e2e/cloud-[^/]+|scripts/cloud-isolation\.test\.mjs|"
    r"testing/cloud-(?:billing|rehearsal)\.[^/]+|docs/cloud-[^/]+\.md)(?:/|$)", re.I)
SIGNATURE = re.compile(
    rb"\b(?:createCloud[W]orkspace|Cloud[S]ubscriptions|cloud_[w]orkspaces|"
    rb"cloud_[u]sage_control|cloud_[o]ps\.permits|cloud_[s]earch\.flows|"
    rb"cloud_[u]sage_open|cloud_[o]ps\.capacity_target)\b|"
    rb"\bx-folkstats-(?:billing|search)\b|/billing/[u]sage|"
    rb"\bImport recent [d]ays\b", re.I)


class Rejected(Exception):
    pass


def check_path(name):
    if PRIVATE_PATH.search(name.replace("\\", "/")):
        raise Rejected("private path")


def check_file(name, stream):
    check_path(name)
    # This negative test supplies forged headers to the standalone UI.
    if name.removeprefix("./") == "e2e/dashboard-edition.spec.mjs":
        content = stream.read()
        for header, value in [(b"billing", b"paused"), (b"search", b"https://callback.test")]:
            line = b'"x-folkstats-' + header + b'": "' + value + b'"'
            content = content.replace(line, b"", 1)
        stream = io.BytesIO(content)
    tail = b""
    while block := stream.read(1024 * 1024):
        data = tail + block
        if SIGNATURE.search(data):
            raise Rejected("private signature")
        tail = data[-128:]


def archive(stream):
    count = 0
    with tarfile.open(fileobj=stream, mode="r|*") as src:
        for member in src:
            check_path(member.name)
            if member.issym() or member.islnk():
                check_path(member.linkname)
            elif member.isfile():
                check_file(member.name, src.extractfile(member))
                count += 1
    return count


def image(stream):
    # Docker save lists every layer from base to tip. Scan each independently,
    # including files hidden by a subsequent whiteout.
    with tarfile.open(fileobj=stream, mode="r:*") as saved:
        manifest = json.load(saved.extractfile("manifest.json"))
        if len(manifest) != 1 or not manifest[0]["Layers"]:
            raise Rejected("expected one local image")
        config = saved.extractfile(manifest[0]["Config"]).read()
        check_file("image.json", io.BytesIO(config))
        layers = manifest[0]["Layers"]
        if len(layers) != len(json.loads(config)["rootfs"]["diff_ids"]):
            raise Rejected("incomplete image")
        for layer in layers:
            archive(saved.extractfile(layer))
        return len(layers)


def outputs():
    folders = ["apps/server/dist", "apps/dashboard/.next/server", "apps/dashboard/.next/static",
               "apps/dashboard/.next/standalone", "apps/mcp/dist"]
    folders += ["packages/" + name + "/dist" for name in ("web", "node", "api-client", "cli", "core")]
    generated = ["apps/server/openapi.json", "packages/api-client/src/schema.ts",
                 "packages/core/metrics.config.schema.json", "docs/cli-index.md"]
    for folder in folders:
        files = [str(path) for path in Path(folder).rglob("*") if path.is_file()]
        if not files:
            raise Rejected("missing build output")
        generated.extend(files)
    for name in generated:
        path = Path(name)
        if path.is_symlink() or not path.resolve().is_relative_to(Path.cwd()):
            raise Rejected("unexpected output link")
        with path.open("rb") as stream:
            check_file(name, stream)
    return len(generated)


def sample(files):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        for name, body in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(body)
            tar.addfile(entry, io.BytesIO(body))
    return data.getvalue()


def controls():
    valid = b"Google Cloud, Cloudflare, Stripe and Polar use workspace 0067"
    clean = sample({"app/server/dist/main.js": valid})
    if archive(io.BytesIO(clean)) != 1:
        raise Rejected("public control failed")
    marker = b"cloud_" + b"usage_control"
    hidden = sample({"app/server/dist/report.js": marker})
    whiteout = sample({"app/server/dist/.wh.report.js": b""})
    config = json.dumps({"rootfs": {"diff_ids": ["one", "two"]}}).encode()
    manifest = json.dumps([{"Config": "metadata", "Layers": ["base", "tip"]}]).encode()
    def saved(base):
        return io.BytesIO(sample({"manifest.json": manifest, "metadata": config, "base": base, "tip": whiteout}))
    if image(saved(clean)) != 2:
        raise Rejected("missing clean layer")
    for probe, reason in [
        (lambda: archive(io.BytesIO(sample({"app/server/dist/cloud/example.js": b""}))), "private path"),
        (lambda: archive(io.BytesIO(sample({"db/closure-migrations/0001.sql": b""}))), "private path"),
        (lambda: check_file("static/a.js.map", io.BytesIO(b"." * 1048570 + marker)), "private signature"),
        (lambda: archive(io.BytesIO(sample({"package/dist/main.js": marker}))), "private signature"),
        (lambda: check_file("e2e/dashboard-edition.spec.mjs", io.BytesIO(marker)), "private signature"),
        (lambda: image(saved(hidden)), "private signature"),
    ]:
        try:
            probe()
        except Rejected as exc:
            if str(exc) != reason:
                raise
        else:
            raise Rejected("seeded content passed")
    print("Standalone exclusion controls passed.")


def main(action, *args):
    if action == "self-test":
        controls()
    elif action == "outputs":
        print("Checked standalone output files", outputs())
    elif action == "image" and len(args) == 1:
        with open(args[0], "rb") as src:
            print("Checked image layers", image(src))
    elif action in ("context", "packages") and args:
        for name in args:
            with open(name, "rb") as src:
                count = archive(src)
                if count < 1:
                    raise Rejected("empty archive")
                print("Checked", action, "files", count)
    else:
        raise Rejected("unknown check")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Rejected as failure:
        sys.exit("Standalone exclusion failed. " + str(failure))
    except Exception:
        sys.exit("Standalone exclusion failed. Unreadable or incomplete input.")
