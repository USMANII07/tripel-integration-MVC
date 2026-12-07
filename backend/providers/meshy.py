from __future__ import annotations

import base64
from pathlib import Path

import httpx

from .base import ProviderTask

API_BASE = "https://api.meshy.ai/openapi/v2"
MODEL_URL_HOSTS = {"assets.meshy.ai"}
MAX_MODEL_BYTES = 250 * 1024 * 1024


class MeshyProvider:
    name = "Meshy"
    model_name = "meshy-7.1"
    max_images = 4

    def __init__(self, api_key: str):
        self.api_key = api_key
        self.headers = {"Authorization": f"Bearer {api_key}"}

    @staticmethod
    def _data_uri(image_bytes: bytes, mime_type: str) -> str:
        encoded = base64.b64encode(image_bytes).decode("ascii")
        return f"data:{mime_type};base64,{encoded}"

    @staticmethod
    def _retry_after(response: httpx.Response) -> int:
        try:
            return max(2, min(60, int(response.headers.get("Retry-After", "5"))))
        except (TypeError, ValueError):
            return 5

    @staticmethod
    def _error_message(response: httpx.Response) -> str:
        try:
            body = response.json()
            message = body.get("message") or body.get("detail") or body.get("error")
            if isinstance(message, dict):
                message = message.get("message")
            if message:
                return str(message)[:600]
        except (ValueError, AttributeError):
            pass
        return f"Meshy returned HTTP {response.status_code}. Check the API key, credits, and service status."

    async def create_task(self, images: list[tuple[bytes, str]]) -> ProviderTask:
        if not 1 <= len(images) <= self.max_images:
            raise RuntimeError(f"Meshy supports one to {self.max_images} images per model.")
        data_uris = [self._data_uri(image, mime) for image, mime in images]
        multiple = len(data_uris) > 1
        endpoint = "multi-image-to-3d" if multiple else "image-to-3d"
        request_body = {
            "ai_model": self.model_name,
            "should_texture": True,
            "texture_model": "meshy-7",
            "target_formats": ["glb"],
            "auto_size": False,
            "origin_at": "center",
        }
        request_body["image_urls" if multiple else "image_url"] = data_uris if multiple else data_uris[0]
        timeout = httpx.Timeout(60, connect=15)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                f"{API_BASE}/{endpoint}",
                headers=self.headers,
                json=request_body,
            )
        if response.status_code not in {200, 202}:
            raise RuntimeError(self._error_message(response))
        try:
            payload = response.json()
        except ValueError as error:
            raise RuntimeError("Meshy returned an invalid task response.") from error
        task_id = payload.get("id")
        if not task_id:
            raise RuntimeError("Meshy did not return a task ID.")
        return ProviderTask(
            task_id=task_id,
            status=str(payload.get("status", "PENDING")).lower(),
            progress=int(payload.get("progress") or 0),
            retry_after=self._retry_after(response),
        )

    async def get_task(self, task_id: str) -> ProviderTask:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.get(f"{API_BASE}/tasks/{task_id}", headers=self.headers)
        if response.status_code != 200:
            raise RuntimeError(self._error_message(response))
        try:
            payload = response.json()
        except ValueError as error:
            raise RuntimeError("Meshy returned an invalid task status.") from error
        status = str(payload.get("status", "IN_PROGRESS")).lower()
        output = payload.get("output") or {}
        model_urls = output.get("model_urls") or {}
        task_error = payload.get("task_error") or {}
        if isinstance(task_error, dict):
            task_error = task_error.get("message") or task_error.get("code")
        return ProviderTask(
            task_id=task_id,
            status=status,
            progress=max(0, min(100, int(payload.get("progress") or 0))),
            retry_after=self._retry_after(response),
            glb_url=model_urls.get("glb"),
            error=str(task_error) if task_error else None,
        )

    async def download_glb(self, url: str, destination: Path) -> None:
        parsed = httpx.URL(url)
        if parsed.scheme != "https" or parsed.host not in MODEL_URL_HOSTS:
            raise RuntimeError("Meshy returned an unexpected model-download host; the GLB was rejected.")
        total_bytes = 0
        async with httpx.AsyncClient(timeout=180, follow_redirects=True) as client:
            async with client.stream("GET", url) as response:
                response.raise_for_status()
                with destination.open("wb") as output:
                    async for chunk in response.aiter_bytes(256 * 1024):
                        total_bytes += len(chunk)
                        if total_bytes > MAX_MODEL_BYTES:
                            raise RuntimeError("Generated GLB is larger than the 250 MB limit.")
                        output.write(chunk)
        with destination.open("rb") as model_file:
            header = model_file.read(12)
        if len(header) != 12 or header[:4] != b"glTF" or int.from_bytes(header[4:8], "little") != 2:
            destination.unlink(missing_ok=True)
            raise RuntimeError("Meshy returned an invalid or incomplete GLB file.")
        if int.from_bytes(header[8:12], "little") != total_bytes:
            destination.unlink(missing_ok=True)
            raise RuntimeError("The downloaded GLB size does not match its header.")

    async def cancel_task(self, task_id: str) -> None:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.delete(f"{API_BASE}/tasks/{task_id}", headers=self.headers)
        if response.status_code not in {200, 202, 204, 409}:
            raise RuntimeError(self._error_message(response))
