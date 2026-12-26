"""Export Python Atlas OpenAPI semantic contract (schemas/params/request/response)."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ATLAS_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ATLAS_ROOT / "src"))

from atlas.api.main import app  # noqa: E402

HTTP_METHODS = {"get", "post", "put", "patch", "delete", "options", "head"}


def build_contract() -> dict:
    spec = app.openapi()
    operations: dict[str, dict] = {}
    for path, item in spec.get("paths", {}).items():
        for method, op in item.items():
            if method not in HTTP_METHODS or not isinstance(op, dict):
                continue
            semantic: dict = {"responses": op.get("responses", {})}
            if op.get("parameters"):
                semantic["parameters"] = op["parameters"]
            if op.get("requestBody"):
                semantic["requestBody"] = op["requestBody"]
            operations[f"{method.upper()} {path}"] = semantic
    components = spec.get("components", {})
    return {
        "source": "python-atlas-openapi",
        "openapi": spec.get("openapi", "3.1.0"),
        "components": {"schemas": components.get("schemas", {})},
        "operations": operations,
    }


def main() -> None:
    contract = build_contract()
    text = json.dumps(contract, ensure_ascii=False, sort_keys=True, indent=2)
    if "--stdout" in sys.argv:
        print(json.dumps(contract, ensure_ascii=False, sort_keys=True))
        return
    target = Path(__file__).resolve().parents[1] / "src" / "openapi_semantic_contract.json"
    target.write_text(text + "\n", encoding="utf-8")
    print(f"wrote {target} operations={len(contract['operations'])} schemas={len(contract['components']['schemas'])}")


if __name__ == "__main__":
    main()
