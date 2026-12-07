from __future__ import annotations

import os

from .base import Image3DProvider
from .meshy import MeshyProvider


def get_provider() -> Image3DProvider:
    provider_name = os.environ.get("AI_PROVIDER", "meshy").strip().lower()
    if provider_name == "meshy":
        api_key = os.environ.get("MESHY_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("AI setup required: set MESHY_API_KEY in the backend .env file.")
        return MeshyProvider(api_key)
    raise RuntimeError(f"AI_PROVIDER '{provider_name}' is not supported. Configure AI_PROVIDER=meshy.")
