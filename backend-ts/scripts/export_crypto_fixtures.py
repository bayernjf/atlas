#!/usr/bin/env python3
"""Export Atlas scrypt + AES-GCM fixture values from the Python oracle."""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from atlas.iam.passwords import hash_password  # noqa: E402
from atlas.security.secrets import AesGcmSecretProvider  # noqa: E402


def main() -> None:
    password = "Atlas-L0-passw0rd!"
    stored = hash_password(password)
    key = bytes(range(32))
    master_key = base64.urlsafe_b64encode(key).decode("ascii").rstrip("=")
    provider = AesGcmSecretProvider(key, kid="k1")
    plaintext = "sk-atlas-spike-1234"
    envelope = provider.encrypt(plaintext)
    payload = {
        "password": password,
        "pythonPasswordHash": stored,
        "masterKeyB64Url": master_key,
        "kid": "k1",
        "plaintext": plaintext,
        "pythonEnvelope": envelope,
    }
    out = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "crypto-python.json"
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
