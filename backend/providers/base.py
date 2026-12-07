from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


@dataclass
class ProviderTask:
    task_id: str
    status: str
    progress: int
    retry_after: int = 5
    glb_url: str | None = None
    error: str | None = None


class Image3DProvider(Protocol):
    name: str
    model_name: str
    max_images: int

    async def create_task(self, images: list[tuple[bytes, str]]) -> ProviderTask: ...

    async def get_task(self, task_id: str) -> ProviderTask: ...

    async def download_glb(self, url: str, destination: Path) -> None: ...

    async def cancel_task(self, task_id: str) -> None: ...
