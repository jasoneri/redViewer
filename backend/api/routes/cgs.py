#!/usr/bin/python
# -*- coding: utf-8 -*-
"""CGS local-service proxy routes.

The rv-agent prompt + tool-calling loop live in :mod:`backend.agent`. This
module is the HTTP surface: CGS service discovery/proxy, diagnostics, cover
avatar proxy, and a thin ``/root/cgs/mcp/chat`` route that delegates each turn
to :class:`backend.agent.app.CgsAgentApp`.
"""

from __future__ import annotations

import asyncio
import json
import hashlib
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from itertools import count
from pathlib import Path
from typing import Any, AsyncIterator, Literal, Optional
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import APIRouter, Header, HTTPException, Query, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from api.mobile_library import (
    book_meta as resolve_book_meta,
    book_meta_map as resolve_book_meta_map,
    item_id,
    library_books,
    local_library_projection,
)
from api.routes.root import is_auth_required, verify_secret
from agent.attached_book import AttachedBookStore, attached_book_store
from core.logging import get_logger
from core import lib_mgr
from infra import backend
# --- rv-agent contract + loop (moved out of this route; see R9) ---
from agent.contract import (
    CGS_MCP_ERR_MCP_TRANSPORT,
    CGS_MCP_ERR_MODEL_DENIED,
    CGS_MCP_ERR_PROTOCOL_INVALID,
    CGS_MCP_ERR_PROVIDER_REJECTED,
    AttachedBookContext,
    BookContext,
    CgsChatExceptionPayload,
    CgsMcpChatRequest,
    CgsMcpLlmRequest,
    ExceptionCauseChain,
    McpChatErrorPayload,
)
from agent.app import CgsAgentApp
from agent.final_summary import CgsFinalSummaryFallbackBuilder
from agent.preflight import PreflightConfigRunner
from agent.result_codec import DEFAULT_RESULT_CODEC
from agent.transport.chat_completions import default_llm_diagnostics
from agent.transport.mcp_client import make_cgs_mcp_client
from jobs.cgs_queue import activate_cgs_job_queue, cgs_job_queue, reset_active_cgs_job_queue
from jobs.cgs_cross_site_mapping import plan_cross_site_episode_mapping, plan_cross_site_repair
from jobs.cgs_library_doctor import plan_library_doctor
from jobs.cgs_reader_mapping import plan_reader_episode_redrive
from jobs.cgs_store import CgsJobStore, default_cgs_job_store
from jobs.cgs_taste_memory import reader_auto_enqueue_block


cgs_router = APIRouter(prefix='/root/cgs')
logger = get_logger()

_CGS_DISCOVERY_FILE_PREFIX = 'cgs-server-'
_CGS_DISCOVERY_FILE_SUFFIX = '.json'
_CGS_DISCOVERY_SCHEMA = 1
_CGS_DISCOVERY_SERVER = 'ComicGUISpider'
_CGS_AVATAR_ALLOWED_HOSTS = {
    'github.com',
    'www.github.com',
    'avatars.githubusercontent.com',
    'user-images.githubusercontent.com',
    'githubusercontent.com',
}
_CGS_PROXY_DIAGNOSTIC_LIMIT = 80
_CGS_HEALTH_TIMEOUT_SECONDS = 1.5
_CGS_HEALTH_CACHE_TTL_SECONDS = 10.0
_CGS_HEALTH_FAILURE_CACHE_TTL_SECONDS = 2.0
_CGS_ENDPOINT_CACHE_TTL_SECONDS = 2.0
_CGS_STATUS_WAIT_POLL_SECONDS = 0.4
_CGS_ENDPOINT_UNCONFIGURED_MESSAGE = 'CGS service endpoint is not discovered'
_CGS_READY_CHECK_PATHS = {
    '/book-episodes',
    '/conf',
    '/events',
    '/search',
    '/sites',
    '/status',
    '/repair-missing-pages',
    '/submit-books',
    '/work/reset',
}
_CGS_READY_CHECK_PREFIXES = ('/subscription/',)
_cgs_proxy_attempts: deque[dict[str, Any]] = deque(maxlen=_CGS_PROXY_DIAGNOSTIC_LIMIT)
_cgs_proxy_attempts_lock = threading.Lock()
_cgs_proxy_request_counter = count(1)
_cgs_job_store: CgsJobStore | None = None
_cgs_endpoint_cache: tuple[float, Any] | None = None


def _get_cgs_job_store() -> CgsJobStore:
    global _cgs_job_store
    if _cgs_job_store is None:
        _cgs_job_store = default_cgs_job_store()
    return _cgs_job_store


class CgsStartRequest(BaseModel):
    command: list[str] | None = None
    executable: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    structured_events: bool = True


class CgsSearchRequest(BaseModel):
    site: int = Field(ge=0)
    keyword: str = Field(min_length=1)
    page: int = Field(default=1, ge=1)
    session_id: str | None = None
    submit_book_keys: list[str] | None = None
    reset_work: bool = False


class CgsEpisodeSelectRequest(BaseModel):
    mode: Literal['latest', 'first', 'all']
    num: int = Field(ge=1)


class CgsBookEpisodesRequest(BaseModel):
    session_id: str = Field(min_length=1)
    book_key: str = Field(min_length=1)


class CgsEpisodeSelectionRequest(BaseModel):
    book_key: str = Field(min_length=1)
    episode_keys: list[str] = Field(min_length=1)


class CgsSubmitBooksRequest(BaseModel):
    session_id: str = Field(min_length=1)
    book_keys: list[str] = Field(default_factory=list)
    episode_selections: list[CgsEpisodeSelectionRequest] = Field(default_factory=list)
    episode_select: CgsEpisodeSelectRequest | None = None


class CgsJobRedriveRequest(BaseModel):
    session_id: str = Field(min_length=1)
    book_keys: list[str] = Field(default_factory=list)
    episode_selections: list[CgsEpisodeSelectionRequest] = Field(default_factory=list)
    episode_select: CgsEpisodeSelectRequest | None = None
    reason: str = Field(default='manual_redrive', min_length=1)


class CgsRepairPlanRedriveRequest(BaseModel):
    reason: str = Field(default='approved_repair_plan_redrive', min_length=1)
    approved_by: str = Field(default='rv_agent', min_length=1, max_length=80)
    approve_model_proposal: bool = False


class CgsJobCancelRequest(BaseModel):
    reason: Literal['user_stop', 'not_interested', 'wrong_book', 'wrong_site', 'storage_limit', 'manual_pause'] = 'user_stop'
    message: str = Field(default='', max_length=200)
    remember: bool = True


class CgsReaderCompletedRequest(BaseModel):
    book: str = Field(min_length=1)
    ep: str = ''
    device_id: str | None = None
    completed_at: str | None = None
    max_next: int = Field(default=1, ge=1, le=5)
    auto_enqueue: bool = False
    cgs_session_id: str | None = None
    cgs_book_key: str | None = None
    next_episode_keys: list[str] = Field(default_factory=list)


class CgsRepairMissingPagesRequest(BaseModel):
    job_id: str | None = None


class CgsLibraryDoctorScanRequest(BaseModel):
    force: bool = False
    max_missing_per_series: int = Field(default=20, ge=1, le=100)


class CgsConfRequest(BaseModel):
    downloaded_handle: str = Field(min_length=1)
    proxies: list[str] | str | None = None
    sv_path: str = Field(min_length=1)


class CgsSubscriptionConfigRequest(BaseModel):
    customname: str = 'default'
    mode: Literal['broadcaster', 'subscriber']
    broadcaster: dict[str, Any] = Field(default_factory=dict)
    subscriber: dict[str, Any] = Field(default_factory=dict)


class CgsSubscriptionModeRequest(BaseModel):
    customname: str = 'default'
    mode: Literal['broadcaster', 'subscriber']


class CgsSubscriptionBookRequest(BaseModel):
    customname: str = 'default'
    site: str = Field(min_length=1)
    url: str = Field(min_length=1)
    title: str = Field(min_length=1)
    enabled: bool = True


class CgsSubscriptionBookPatchRequest(BaseModel):
    site: str | None = None
    url: str | None = None
    title: str | None = None
    enabled: bool | None = None


class CgsSubscriptionFollowRequest(BaseModel):
    customname: str = 'default'
    bid: str = Field(min_length=1)
    alias: str = ''


class CgsSubscriptionFollowPatchRequest(BaseModel):
    bid: str | None = None
    alias: str | None = None


class CgsAttachBookRequest(BaseModel):
    session_id: str = Field(min_length=1)
    id: str = Field(min_length=1)
    title: str | None = None


class CgsDetachBookRequest(BaseModel):
    session_id: str = Field(min_length=1)
    attach_book_id: str = Field(min_length=1)


CGS_EPISODE_SELECT_CONTRACT_SCHEMA: dict[str, Any] = {
    'type': 'object',
    'properties': {
        'mode': {
            'type': 'string',
            'enum': ['latest', 'first', 'all'],
            'description': 'Manga episode selection mode. Omitted episode_select defaults to first 1.',
        },
        'num': {
            'type': 'integer',
            'minimum': 1,
            'description': 'Number of episodes for latest/first; ignored for all and clamped by CGS.',
        },
    },
    'required': ['mode', 'num'],
    'additionalProperties': False,
}


class CgsServiceProxyError(Exception):
    def __init__(self, status_code: int, code: str, message: str, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.extra = dict(extra or {})

    @property
    def detail(self) -> dict[str, Any]:
        return {'code': self.code, 'message': self.message, **self.extra}


@dataclass(frozen=True, slots=True)
class _ServiceEndpoint:
    base_url: str
    token: str = ''
    source: str = 'synced'
    discovery: dict[str, Any] | None = None


class CgsServiceProxy:
    def __init__(self, *, timeout: float = 30.0, transport: httpx.AsyncBaseTransport | None = None):
        self.timeout = timeout
        self.transport = transport
        self._clients: dict[tuple[str, str], httpx.AsyncClient] = {}
        self._health_cache: dict[tuple[str, str], tuple[float, bool]] = {}

    async def _client_for(self, endpoint: _ServiceEndpoint) -> httpx.AsyncClient:
        key = (endpoint.base_url, endpoint.token)
        client = self._clients.get(key)
        if client is None or client.is_closed:
            old_client = client
            client = httpx.AsyncClient(
                base_url=endpoint.base_url,
                timeout=self.timeout,
                transport=self.transport,
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            )
            self._clients[key] = client
            if old_client is not None:
                await old_client.aclose()
        return client

    async def aclose(self) -> None:
        clients = list(self._clients.values())
        self._clients.clear()
        self._health_cache.clear()
        for client in clients:
            await client.aclose()

    async def get(self, path: str) -> dict[str, Any]:
        return await self.request('GET', path)

    async def post(self, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        return await self.request('POST', path, json=payload or {})

    async def request(self, method: str, path: str, **kwargs) -> dict[str, Any]:
        endpoints = _service_endpoints()
        attempt_entry: dict[str, Any] = {
            'request_id': next(_cgs_proxy_request_counter),
            'timestamp': _utc_timestamp(),
            'method': method.upper(),
            'path': path,
            'candidates': [_public_endpoint(endpoint) for endpoint in endpoints],
            'health_checks': [],
            'attempts': [],
        }
        started = time.perf_counter()
        if not endpoints:
            exc = CgsServiceProxyError(503, 'unconfigured', _CGS_ENDPOINT_UNCONFIGURED_MESSAGE)
            attempt_entry['result'] = {'ok': False, 'status_code': exc.status_code, **exc.detail}
            attempt_entry['duration_ms'] = _elapsed_ms(started)
            _record_cgs_proxy_attempt(attempt_entry)
            raise exc
        try:
            if _requires_ready_check(path):
                endpoints = await self._ready_endpoints(endpoints, attempt_entry=attempt_entry)
                if not endpoints:
                    exc = CgsServiceProxyError(503, 'unavailable', 'CGS service is unavailable: no healthy endpoint')
                    attempt_entry['result'] = {'ok': False, 'status_code': exc.status_code, **exc.detail}
                    raise exc
            last_exc: CgsServiceProxyError | None = None
            for index, endpoint in enumerate(endpoints):
                attempt_log = _public_endpoint(endpoint)
                attempt_log['started_at'] = _utc_timestamp()
                attempt_entry['attempts'].append(attempt_log)
                try:
                    data = await self._request_once(endpoint, method, path, attempt_log=attempt_log, **kwargs)
                    attempt_entry['result'] = {
                        'ok': True,
                        'status_code': attempt_log.get('status_code', 200),
                    }
                    return data
                except CgsServiceProxyError as exc:
                    last_exc = exc
                    self._health_cache.pop((endpoint.base_url, endpoint.token), None)
                    if index == len(endpoints) - 1:
                        attempt_entry['result'] = {'ok': False, 'status_code': exc.status_code, **exc.detail}
                        raise
            if last_exc is not None:
                attempt_entry['result'] = {'ok': False, 'status_code': last_exc.status_code, **last_exc.detail}
                raise last_exc
            exc = CgsServiceProxyError(503, 'unconfigured', _CGS_ENDPOINT_UNCONFIGURED_MESSAGE)
            attempt_entry['result'] = {'ok': False, 'status_code': exc.status_code, **exc.detail}
            raise exc
        finally:
            attempt_entry['duration_ms'] = _elapsed_ms(started)
            _record_cgs_proxy_attempt(attempt_entry)

    async def ready_endpoint(self, purpose: str) -> _ServiceEndpoint:
        endpoints = _service_endpoints()
        attempt_entry: dict[str, Any] = {
            'request_id': next(_cgs_proxy_request_counter),
            'timestamp': _utc_timestamp(),
            'method': 'PROBE',
            'path': purpose,
            'candidates': [_public_endpoint(endpoint) for endpoint in endpoints],
            'health_checks': [],
            'attempts': [],
        }
        started = time.perf_counter()
        try:
            if not endpoints:
                raise CgsServiceProxyError(503, 'unconfigured', _CGS_ENDPOINT_UNCONFIGURED_MESSAGE)
            ready = await self._ready_endpoints(endpoints, attempt_entry=attempt_entry)
            if not ready:
                raise CgsServiceProxyError(503, 'unavailable', 'CGS service is unavailable: no healthy endpoint')
            attempt_entry['result'] = {'ok': True, 'status_code': 200, 'code': 'ok', 'message': 'ready'}
            return ready[0]
        except CgsServiceProxyError as exc:
            attempt_entry['result'] = {'ok': False, 'status_code': exc.status_code, **exc.detail}
            raise
        finally:
            attempt_entry['duration_ms'] = _elapsed_ms(started)
            _record_cgs_proxy_attempt(attempt_entry)

    async def _ready_endpoints(
        self,
        endpoints: tuple[_ServiceEndpoint, ...],
        *,
        attempt_entry: dict[str, Any],
    ) -> tuple[_ServiceEndpoint, ...]:
        ready: list[_ServiceEndpoint] = []
        now = time.monotonic()
        for endpoint in endpoints:
            attempt_log = _public_endpoint(endpoint)
            attempt_log['started_at'] = _utc_timestamp()
            attempt_entry.setdefault('health_checks', []).append(attempt_log)
            key = (endpoint.base_url, endpoint.token)
            cached = self._health_cache.get(key)
            if cached is not None and cached[0] > now:
                _finish_proxy_health_log(
                    attempt_log,
                    time.perf_counter(),
                    ok=cached[1],
                    status_code=200 if cached[1] else 503,
                    code='cached' if cached[1] else 'cached_failure',
                    message='health cache hit' if cached[1] else 'health cache failure',
                )
                if cached[1]:
                    ready.append(endpoint)
                continue
            ok = await self._health_check_once(endpoint, attempt_log=attempt_log)
            self._health_cache[key] = (
                now + (_CGS_HEALTH_CACHE_TTL_SECONDS if ok else _CGS_HEALTH_FAILURE_CACHE_TTL_SECONDS),
                ok,
            )
            if ok:
                ready.append(endpoint)
        return tuple(ready)

    async def _health_check_once(self, endpoint: _ServiceEndpoint, *, attempt_log: dict[str, Any]) -> bool:
        started = time.perf_counter()
        headers = {'Authorization': f'Bearer {endpoint.token}'} if endpoint.token else {}
        try:
            response = await (await self._client_for(endpoint)).get(
                '/health', headers=headers, timeout=_CGS_HEALTH_TIMEOUT_SECONDS
            )
        except httpx.TimeoutException as exc:
            _finish_proxy_health_log(attempt_log, started, ok=False, status_code=504, code='timeout', message=str(exc))
            return False
        except httpx.RequestError as exc:
            _finish_proxy_health_log(
                attempt_log, started, ok=False, status_code=503, code='unavailable', message=str(exc)
            )
            return False
        if response.status_code >= 400:
            _finish_proxy_health_log(
                attempt_log,
                started,
                ok=False,
                status_code=response.status_code,
                code='health_failed',
                message=f'health returned HTTP {response.status_code}',
            )
            return False
        try:
            payload = response.json()
        except ValueError as exc:
            _finish_proxy_health_log(
                attempt_log, started, ok=False, status_code=502, code='invalid_health', message=str(exc)
            )
            return False
        server_ok = isinstance(payload, dict) and payload.get('server') == _CGS_DISCOVERY_SERVER
        auth_ok = not (payload.get('authenticated') is True and payload.get('authorized') is not True)
        ok = bool(server_ok and auth_ok)
        _finish_proxy_health_log(
            attempt_log,
            started,
            ok=ok,
            status_code=response.status_code if ok else 503,
            code='ok' if ok else 'invalid_health',
            message='ok' if ok else 'health payload did not match CGS Server',
        )
        return ok

    async def _request_once(
        self,
        endpoint: _ServiceEndpoint,
        method: str,
        path: str,
        *,
        attempt_log: dict[str, Any] | None = None,
        **kwargs,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        headers = dict(kwargs.pop('headers', {}) or {})
        if endpoint.token:
            headers['Authorization'] = f'Bearer {endpoint.token}'
        try:
            request_kwargs = dict(kwargs)
            request_kwargs.setdefault('timeout', self.timeout)
            response = await (await self._client_for(endpoint)).request(
                method, path, headers=headers, **request_kwargs
            )
        except httpx.ConnectError as exc:
            _finish_proxy_attempt_log(
                attempt_log, started, status_code=503, code='unavailable', message=f'CGS service is unavailable: {exc}'
            )
            raise CgsServiceProxyError(503, 'unavailable', f'CGS service is unavailable: {exc}') from exc
        except httpx.TimeoutException as exc:
            _finish_proxy_attempt_log(
                attempt_log, started, status_code=504, code='timeout', message=f'CGS service request timed out: {exc}'
            )
            raise CgsServiceProxyError(504, 'timeout', f'CGS service request timed out: {exc}') from exc
        except httpx.RequestError as exc:
            _finish_proxy_attempt_log(
                attempt_log,
                started,
                status_code=502,
                code='upstream_failed',
                message=f'CGS service request failed: {exc}',
            )
            raise CgsServiceProxyError(502, 'upstream_failed', f'CGS service request failed: {exc}') from exc
        if response.status_code >= 400:
            exc = _upstream_http_error(response)
            _finish_proxy_attempt_log(
                attempt_log, started, status_code=response.status_code, code=exc.code, message=exc.message
            )
            raise exc
        try:
            data = response.json()
        except ValueError as exc:
            _finish_proxy_attempt_log(
                attempt_log,
                started,
                status_code=502,
                code='invalid_response',
                message='CGS service returned invalid JSON',
            )
            raise CgsServiceProxyError(502, 'invalid_response', 'CGS service returned invalid JSON') from exc
        if not isinstance(data, dict):
            _finish_proxy_attempt_log(
                attempt_log,
                started,
                status_code=502,
                code='invalid_response',
                message='CGS service response must be an object',
            )
            raise CgsServiceProxyError(502, 'invalid_response', 'CGS service response must be an object')
        _finish_proxy_attempt_log(attempt_log, started, status_code=response.status_code, code='ok', message='ok')
        return data


def _service_base_url() -> str:
    _reload_config()
    endpoint = _preferred_service_endpoint()
    return endpoint.base_url if endpoint is not None else ''


def _service_token() -> str:
    _reload_config()
    endpoint = _preferred_service_endpoint()
    return endpoint.token if endpoint is not None else ''


def _reload_config() -> None:
    if backend.config.is_writable():
        backend.config.reload()


def _service_endpoints() -> tuple[_ServiceEndpoint, ...]:
    global _cgs_endpoint_cache
    now = time.monotonic()
    if _cgs_endpoint_cache is not None and _cgs_endpoint_cache[0] > now:
        return _cgs_endpoint_cache[1]
    _reload_config()
    endpoints: list[_ServiceEndpoint] = []
    seen: set[tuple[str, str]] = set()
    for discovery in _discovered_service_endpoints():
        _append_endpoint(endpoints, seen, discovery)
    if configured := _configured_service_endpoint():
        _append_endpoint(endpoints, seen, configured)
    result = tuple(endpoints)
    if result:
        _cgs_endpoint_cache = (now + _CGS_ENDPOINT_CACHE_TTL_SECONDS, result)
    return result


def _append_endpoint(endpoints: list[_ServiceEndpoint], seen: set[tuple[str, str]], endpoint: _ServiceEndpoint) -> None:
    key = (endpoint.base_url, endpoint.token)
    if key in seen:
        return
    endpoints.append(endpoint)
    seen.add(key)


def _requires_ready_check(path: str) -> bool:
    return path in _CGS_READY_CHECK_PATHS or any(path.startswith(prefix) for prefix in _CGS_READY_CHECK_PREFIXES)


def _preferred_service_endpoint() -> _ServiceEndpoint | None:
    endpoints = _service_endpoints()
    return endpoints[0] if endpoints else None


def _configured_service_endpoint() -> _ServiceEndpoint | None:
    base_url = str(
        backend.config.get('cgs_server_base_url') or ''
    ).strip().rstrip('/')
    if not base_url:
        return None
    return _ServiceEndpoint(
        base_url=base_url,
        token=str(backend.config.get('cgs_server_token') or '').strip(),
        source='synced',
    )


def _discovered_service_endpoints() -> tuple[_ServiceEndpoint, ...]:
    runtime_dir = _service_runtime_dir()
    if runtime_dir is None or not runtime_dir.exists():
        return ()
    paths = sorted(
        runtime_dir.glob(f'{_CGS_DISCOVERY_FILE_PREFIX}*{_CGS_DISCOVERY_FILE_SUFFIX}'),
        key=lambda path: path.stat().st_mtime_ns if path.exists() else 0,
        reverse=True,
    )
    endpoints: list[_ServiceEndpoint] = []
    for path in paths:
        record = _read_discovery_record(path)
        if record is not None:
            endpoints.append(record)
    return tuple(endpoints)


def _service_runtime_dir() -> Path | None:
    runtime_dir = backend.config.get('cgs_server_runtime_dir')
    if not runtime_dir:
        return None
    return Path(str(runtime_dir))


def _read_discovery_record(path: Path) -> _ServiceEndpoint | None:
    try:
        payload = json.loads(path.read_text(encoding='utf-8'))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get('schema') != _CGS_DISCOVERY_SCHEMA or payload.get('server') != _CGS_DISCOVERY_SERVER:
        return None
    base_url = str(payload.get('connect_url') or '').strip().rstrip('/')
    token = str(payload.get('token') or '').strip()
    if not base_url:
        return None
    discovery = {
        key: payload.get(key)
        for key in ('instance_id', 'pid', 'version', 'created_at', 'bind_host', 'port', 'health_url', 'surfaces')
        if key in payload
    }
    return _ServiceEndpoint(base_url=base_url, token=token, source='discovery', discovery=discovery)


def _utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


def _elapsed_ms(started: float) -> int:
    return max(0, int(round((time.perf_counter() - started) * 1000)))


def _public_endpoint(endpoint: _ServiceEndpoint) -> dict[str, Any]:
    payload: dict[str, Any] = {
        'source': endpoint.source,
        'base_url': endpoint.base_url,
        'token_present': bool(endpoint.token),
    }
    if endpoint.discovery:
        payload['discovery'] = dict(endpoint.discovery)
    return payload


def _finish_proxy_attempt_log(
    attempt_log: dict[str, Any] | None,
    started: float,
    *,
    status_code: int,
    code: str,
    message: str,
) -> None:
    if attempt_log is None:
        return
    attempt_log.update(
        {
            'duration_ms': _elapsed_ms(started),
            'status_code': status_code,
            'code': code,
            'message': message,
            'ok': 200 <= status_code < 400 and code == 'ok',
        }
    )


def _finish_proxy_health_log(
    attempt_log: dict[str, Any],
    started: float,
    *,
    ok: bool,
    status_code: int,
    code: str,
    message: str,
) -> None:
    attempt_log['health'] = {
        'ok': bool(ok),
        'duration_ms': _elapsed_ms(started),
        'status_code': int(status_code),
        'code': code,
        'message': message,
    }


def _record_cgs_proxy_attempt(entry: dict[str, Any]) -> None:
    with _cgs_proxy_attempts_lock:
        _cgs_proxy_attempts.append(dict(entry))


def _cgs_proxy_diagnostics() -> dict[str, Any]:
    endpoints = _service_endpoints()
    with _cgs_proxy_attempts_lock:
        attempts = list(_cgs_proxy_attempts)
    return {
        'configured': bool(endpoints),
        'candidates': [_public_endpoint(endpoint) for endpoint in endpoints],
        'attempts': attempts,
    }


def _clear_cgs_proxy_diagnostics() -> None:
    with _cgs_proxy_attempts_lock:
        _cgs_proxy_attempts.clear()


def _status_from_unconfigured() -> dict[str, Any]:
    return {
        'status': 'unconfigured',
        'configured': False,
        'available': False,
        'reason': _CGS_ENDPOINT_UNCONFIGURED_MESSAGE,
        'executable': None,
        'memory_persistent': True,
        'job': None,
    }


def _unsupported_start_response() -> dict[str, Any]:
    return {
        'success': False,
        'status': 'deprecated',
        'code': 'unsupported_start',
        'message': 'redViewer no longer starts CGS. Start cgs-service through the dedicated launcher/watchdog.',
    }


def _queue_pressure_error_extra(detail: dict[str, Any], *, code: str) -> dict[str, Any]:
    if code not in {'queue_full', 'job_running'}:
        return {}
    extra: dict[str, Any] = {}
    for key in ('queued_count', 'queue_capacity', 'queue_available', 'queue_position', 'retry_after_seconds'):
        value = detail.get(key)
        if isinstance(value, (int, float)):
            extra[key] = value
    return extra


def _upstream_http_error(response: httpx.Response) -> CgsServiceProxyError:
    code = 'upstream_failed'
    message = f'CGS service returned HTTP {response.status_code}'
    extra: dict[str, Any] = {}
    try:
        payload = response.json()
    except ValueError:
        payload = None
    detail = payload.get('detail') if isinstance(payload, dict) else None
    if isinstance(detail, dict):
        code = str(detail.get('code') or code)
        message = str(detail.get('message') or message)
        extra = _queue_pressure_error_extra(detail, code=code)
    elif isinstance(payload, dict):
        code = str(payload.get('code') or code)
        message = str(payload.get('message') or payload.get('error') or message)
        extra = _queue_pressure_error_extra(payload, code=code)
    elif isinstance(detail, str):
        message = detail
    return CgsServiceProxyError(response.status_code, code, message, extra=extra)


def _require_secret(x_secret: Optional[str]) -> None:
    if is_auth_required() and not verify_secret(x_secret or ''):
        raise HTTPException(401, '鉴权失败')


def _normalize_cgs_cover_url(base_url: str, value: str) -> str:
    if not base_url:
        raise HTTPException(503, {'code': 'unconfigured', 'message': _CGS_ENDPOINT_UNCONFIGURED_MESSAGE})
    raw = str(value or '').strip()
    if not raw:
        raise HTTPException(400, {'code': 'invalid_cover_url', 'message': 'cover URL is required'})
    raw = urljoin(f'{base_url}/', raw)
    parts = urlsplit(raw)
    if parts.scheme not in {'http', 'https'} or not parts.netloc:
        raise HTTPException(400, {'code': 'invalid_cover_url', 'message': 'cover URL must be an HTTP URL'})
    base_parts = urlsplit(base_url)
    if parts.scheme != base_parts.scheme or parts.netloc != base_parts.netloc or not parts.path.startswith('/cover/'):
        raise HTTPException(400, {'code': 'invalid_cover_url', 'message': 'cover URL must be a CGS static cover URL'})
    return raw


def _normalize_cgs_avatar_url(value: str) -> str:
    raw = str(value or '').strip()
    if not raw:
        raise HTTPException(400, {'code': 'invalid_avatar_url', 'message': 'avatar URL is required'})
    parts = urlsplit(raw)
    host = parts.netloc.split('@')[-1].split(':', 1)[0].lower()
    if parts.scheme not in {'http', 'https'} or not parts.netloc:
        raise HTTPException(400, {'code': 'invalid_avatar_url', 'message': 'avatar URL must be an HTTP URL'})
    if host not in _CGS_AVATAR_ALLOWED_HOSTS:
        raise HTTPException(400, {'code': 'invalid_avatar_url', 'message': 'avatar URL must be a GitHub image URL'})
    return raw


def _raise_proxy_error(exc: CgsServiceProxyError) -> None:
    raise HTTPException(exc.status_code, exc.detail) from exc


class AttachedBookRequestResolver:
    def __init__(self, store: AttachedBookStore, req: CgsMcpChatRequest) -> None:
        self._store = store
        self._req = req

    def resolve(self) -> CgsMcpChatRequest:
        attach_book_ids = self.attach_book_ids()
        if not attach_book_ids:
            return self._req.model_copy(update={
                'book_context': None,
                'attached_book_list': [],
            })
        return AttachedBookLibraryResolver.current(self._store).resolve_chat_request(self._req, attach_book_ids)

    def attach_book_ids(self) -> list[str]:
        raw_attach_ids = self._req.attach_book_ids or ([self._req.attach_book_id] if self._req.attach_book_id else [])
        return list(dict.fromkeys(
            clean_id
            for attach_book_id in raw_attach_ids
            if (clean_id := str(attach_book_id or '').strip())
        ))


class AttachedBookLibraryResolver:
    def __init__(
        self,
        *,
        store: AttachedBookStore,
        cache: Any,
        meta_map: dict[str, Any],
        books: list[dict[str, Any]],
    ) -> None:
        self._store = store
        self._cache = cache
        self._meta_map = meta_map
        self._books = books

    @classmethod
    def current(cls, store: AttachedBookStore) -> 'AttachedBookLibraryResolver':
        cache = lib_mgr.active_cache
        if not cache:
            raise HTTPException(503, {'code': 'library_unavailable', 'message': 'library is not loaded'})
        meta_map = resolve_book_meta_map(cache.backend)
        items = sorted(cache.books_index.values(), key=lambda row: row.mtime, reverse=True)
        return cls(
            store=store,
            cache=cache,
            meta_map=meta_map,
            books=library_books(items, 'time_desc', meta_map),
        )

    def book_by_id(self, book_id: str) -> Any:
        for item in self._cache.books_index.values():
            if item_id(item.book, item.ep or '') == book_id:
                return item
        for row in self._books:
            if str(row.get('id') or '') == book_id:
                return row
        raise HTTPException(404, {'code': 'attach_book_not_found', 'message': 'book not found in current library'})

    def book_context(self, book: str, *, book_id: str | None = None) -> BookContext:
        meta = resolve_book_meta(book, self._meta_map)
        if book_id is not None:
            book_row = next((row for row in self._books if str(row.get('id') or '') == book_id), None)
        else:
            book_row = next((row for row in self._books if str(row.get('book') or '') == book), None)
        if book_row is None:
            raise HTTPException(404, {'code': 'attach_book_not_found', 'message': 'book not found in current library'})
        return BookContext(
            book=book,
            title=book_row.get('title') or meta.get('title'),
            artist=meta.get('artist'),
            source=meta.get('source'),
            tags=meta.get('tags') or [],
            btype=meta.get('btype'),
            category=meta.get('category'),
            type=meta.get('type'),
            local_library=local_library_projection(book_row),
        )

    def resolve_attached_contexts(self, attach_book_ids: list[str]) -> list[AttachedBookContext]:
        attached: list[AttachedBookContext] = []
        for attach_book_id in attach_book_ids:
            record = self._store.get(attach_book_id)
            if record is None:
                raise HTTPException(409, {'code': 'attach_book_invalid', 'message': '附加书籍已失效，请重新附加当前书。'})
            try:
                book_context = self.book_context(record.book, book_id=record.book_id)
            except HTTPException as exc:
                self._store.remove(attach_book_id)
                raise HTTPException(
                    409,
                    {'code': 'attach_book_invalid', 'message': '附加书籍已失效，请重新附加当前书。'},
                ) from exc
            attached.append(AttachedBookContext(
                attach_book_id=record.attach_book_id,
                book_id=record.book_id,
                book=record.book,
                title=record.title,
                source=book_context.source,
                book_context=book_context,
            ))
        return attached

    def resolve_chat_request(self, req: CgsMcpChatRequest, attach_book_ids: list[str]) -> CgsMcpChatRequest:
        try:
            attached_book_list = self.resolve_attached_contexts(attach_book_ids)
        except HTTPException as exc:
            raise HTTPException(
                409,
                {'code': 'attach_book_invalid', 'message': '附加书籍已失效，请重新附加当前书。'},
            ) from exc
        return req.model_copy(update={
            'book_context': attached_book_list[0].book_context if attached_book_list else None,
            'attached_book_list': attached_book_list,
        })

    def create_attachment(self, req: CgsAttachBookRequest) -> dict[str, str]:
        item = self.book_by_id(req.id)
        book = item.book if hasattr(item, 'book') else str(item.get('book') or '')
        title = req.title or (item.book if hasattr(item, 'book') else str(item.get('title') or book))
        record = self._store.create(book_id=req.id, book=book, title=title)
        return {
            'attach_book_id': record.attach_book_id,
            'title': record.title or book,
            'book': book,
        }


def _validate_book_episodes_response(data: dict[str, Any]) -> dict[str, Any]:
    book_key = data.get('book_key')
    episodes = data.get('episodes')
    if not isinstance(book_key, str) or not book_key:
        raise HTTPException(502, {'code': 'invalid_response', 'message': 'CGS book-episodes response must include book_key'})
    if not isinstance(episodes, list) or any(not isinstance(episode, dict) for episode in episodes):
        raise HTTPException(502, {'code': 'invalid_response', 'message': 'CGS book-episodes response episodes must be a list'})
    for episode in episodes:
        episode_key = episode.get('episode_key')
        name = episode.get('name')
        if not isinstance(episode_key, str) or not episode_key or 'idx' not in episode or not isinstance(name, str):
            raise HTTPException(
                502,
                {
                    'code': 'invalid_response',
                    'message': 'CGS book-episodes items must include episode_key, idx, and name',
                },
            )
    return data


cgs_service = CgsServiceProxy()
cgs_cover_transport: httpx.AsyncBaseTransport | None = None
cgs_llm_transport: httpx.AsyncBaseTransport | None = None
cgs_mcp_client_factory = None


def _sse_event(event: str, data: dict[str, Any]) -> str:
    payload = json.dumps(data, ensure_ascii=False, default=DEFAULT_RESULT_CODEC.json_default)
    return f'event: {event}\ndata: {payload}\n\n'


def _mcp_failure_final_payload(message: str, final_summary: Any, error_payload: dict[str, Any]) -> dict[str, Any]:
    payload = {
        'success': False,
        'summary': message,
        'final_summary': final_summary.model_dump(mode='json'),
        'schema_version': 1,
    }
    for key in ('class', 'fields', 'request_id', 'status_code', 'code'):
        if key in error_payload:
            payload[key] = error_payload[key]
    return payload


async def _mcp_endpoint() -> _ServiceEndpoint:
    return await cgs_service.ready_endpoint('/mcp')


async def _read_cgs_progress() -> tuple[Any, Any]:
    status = await cgs_service.get('/status')
    events = await cgs_service.get('/events')
    return status, events


def _configure_cgs_job_queue(*, start_supervisor: bool = True) -> None:
    cgs_job_queue.configure(
        submitter=lambda payload: cgs_service.post('/submit-books', payload),
        progress_reader=_read_cgs_progress,
        idle_maintenance=_run_library_doctor_idle_maintenance,
        repair_planner=_run_cross_site_repair_auto_planner,
        auto_redrive_repair_plans=True,
        store=_get_cgs_job_store(),
    )
    if start_supervisor:
        cgs_job_queue.start_supervisor()


async def _run_cross_site_repair_auto_planner(parent_snapshot: dict[str, Any]) -> dict[str, Any]:
    title = _repair_parent_title(parent_snapshot)
    if not title:
        return {
            'isError': True,
            'code': 'missing_expected_title',
            'message': 'automatic cross-site repair needs parent book/title metadata',
        }
    session_id = _repair_parent_session_id(parent_snapshot)
    if not session_id:
        return {
            'isError': True,
            'code': 'missing_session_id',
            'message': 'automatic cross-site repair needs the original CGS session_id',
        }
    endpoint = await _mcp_endpoint()
    async with make_cgs_mcp_client(endpoint, cgs_mcp_client_factory) as client:
        sites = _mcp_sites(await client.call_tool('cgs_list_sites', {}))
        if not sites:
            return {'isError': True, 'code': 'missing_cgs_sites', 'message': 'cgs_list_sites returned no usable sites'}
        candidates: list[dict[str, Any]] = []
        for site in sites[:10]:
            site_index = site.get('site_index')
            if not isinstance(site_index, int):
                continue
            search_result = _mcp_json(await client.call_tool(
                'cgs_search_books',
                {'site': site_index, 'keyword': title, 'page': 1},
            ))
            for book in _mcp_books(search_result):
                candidates.append({
                    **book,
                    'site_index': site_index,
                    'site': book.get('site') or site.get('spider_name') or site_index,
                })
        candidate_plan = plan_cross_site_repair(
            parent_task_id=str(parent_snapshot.get('task_id') or ''),
            parent_snapshot=parent_snapshot,
            candidates=candidates,
            expected_title=title,
        )
        if candidate_plan.get('success') is not True:
            return {
                'isError': True,
                'code': candidate_plan.get('code') or 'cross_site_candidate_not_selected',
                'message': candidate_plan.get('message') or 'No safe cross-site candidate was selected',
                'candidate_plan': candidate_plan,
            }
        selected = candidate_plan['selected_candidate']
        episodes_result = _mcp_json(await client.call_tool(
            'cgs_list_book_episodes',
            {'book_key': selected['book_key']},
        ))
        episodes = episodes_result.get('episodes') if isinstance(episodes_result, dict) else None
        mapping_plan = plan_cross_site_episode_mapping(
            parent_task_id=str(parent_snapshot.get('task_id') or ''),
            parent_snapshot=parent_snapshot,
            session_id=session_id,
            book_key=str(selected['book_key']),
            episodes=episodes,
        )
        if mapping_plan.get('success') is True:
            return mapping_plan
        if str(mapping_plan.get('code') or '') not in {
            'missing_parent_episode_titles',
            'cross_site_episode_mapping_missing',
            'cross_site_episode_mapping_ambiguous',
        }:
            return mapping_plan
        proposal = await _run_cross_site_mapping_model_proposal(
            parent_snapshot=parent_snapshot,
            book_key=str(selected['book_key']),
            episodes=episodes,
            deterministic_plan=mapping_plan,
        )
        if proposal is None:
            return mapping_plan
        if proposal.get('isError'):
            return proposal
        return plan_cross_site_episode_mapping(
            parent_task_id=str(parent_snapshot.get('task_id') or ''),
            parent_snapshot=parent_snapshot,
            session_id=session_id,
            book_key=str(selected['book_key']),
            episodes=episodes,
            mapping_proposal=proposal,
        )


async def _run_cross_site_mapping_model_proposal(
    *,
    parent_snapshot: dict[str, Any],
    book_key: str,
    episodes: Any,
    deterministic_plan: dict[str, Any],
) -> dict[str, Any] | None:
    llm = _repair_mapping_llm_config()
    if llm is None:
        return None
    if not isinstance(episodes, list):
        return None
    request_payload = {
        'model': llm.model,
        'messages': _repair_mapping_llm_messages(parent_snapshot, book_key=book_key, episodes=episodes),
        'max_completion_tokens': 1000,
        'temperature': 0,
        'stream': False,
    }
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=120.0), transport=cgs_llm_transport) as client:
            response = await client.post(
                _llm_chat_completion_url(llm.base_url),
                headers={
                    'Accept': 'application/json',
                    'Authorization': llm.api_key,
                    'Content-Type': 'application/json',
                },
                json=request_payload,
            )
    except httpx.HTTPError as exc:
        return {
            'isError': True,
            'code': 'mapping_proposal_transport_failed',
            'message': f'cross-site mapping proposal request failed: {type(exc).__name__}: {exc}',
            'deterministic_plan': deterministic_plan,
        }
    if response.status_code >= 400:
        return {
            'isError': True,
            'code': 'mapping_proposal_provider_rejected',
            'message': f'cross-site mapping proposal provider returned HTTP {response.status_code}',
            'deterministic_plan': deterministic_plan,
        }
    try:
        payload = response.json()
    except ValueError as exc:
        return {
            'isError': True,
            'code': 'mapping_proposal_invalid_response',
            'message': f'cross-site mapping proposal response was not JSON: {exc}',
            'deterministic_plan': deterministic_plan,
        }
    content = _llm_message_content(payload)
    if not content:
        return {
            'isError': True,
            'code': 'mapping_proposal_empty_response',
            'message': 'cross-site mapping proposal response did not include message content',
            'deterministic_plan': deterministic_plan,
        }
    try:
        proposal = json.loads(content)
    except ValueError as exc:
        return {
            'isError': True,
            'code': 'mapping_proposal_invalid_json',
            'message': f'cross-site mapping proposal content was not JSON: {exc}',
            'deterministic_plan': deterministic_plan,
        }
    if isinstance(proposal, list):
        proposal = {'mappings': proposal}
    if not isinstance(proposal, dict):
        return {
            'isError': True,
            'code': 'mapping_proposal_invalid_payload',
            'message': 'cross-site mapping proposal must be an object or mapping list',
            'deterministic_plan': deterministic_plan,
        }
    return proposal


def _repair_mapping_llm_config() -> CgsMcpLlmRequest | None:
    _reload_config()
    base_url = str(backend.config.get('cgs_repair_llm_base_url') or '').strip()
    api_key = str(backend.config.get('cgs_repair_llm_api_key') or '').strip()
    model = str(backend.config.get('cgs_repair_llm_model') or '').strip()
    if not base_url or not api_key or not model:
        return None
    return CgsMcpLlmRequest(base_url=base_url, api_key=api_key, model=model)


def _llm_chat_completion_url(base_url: str) -> str:
    base = base_url.strip().rstrip('/')
    if base.endswith('/chat/completions'):
        return base
    if base.endswith('/v1'):
        return f'{base}/chat/completions'
    return f'{base}/v1/chat/completions'


def _repair_mapping_llm_messages(
    parent_snapshot: dict[str, Any],
    *,
    book_key: str,
    episodes: list[Any],
) -> list[dict[str, str]]:
    prompt_payload = {
        'parent_task_id': parent_snapshot.get('task_id'),
        'source_episode_targets': _repair_mapping_parent_targets(parent_snapshot),
        'target_book_key': book_key,
        'target_episodes': [
            {
                'episode_key': str(item.get('episode_key') or '').strip(),
                'idx': item.get('idx'),
                'name': str(item.get('name') or '').strip(),
            }
            for item in episodes
            if isinstance(item, dict)
        ],
    }
    return [
        {
            'role': 'system',
            'content': (
                'You propose manga cross-site episode mappings as JSON only. '
                'Return {"mappings":[{"source_episode_key":"...","source_episode_title":"...",'
                '"target_episode_key":"...","confidence":0.0,"reason":"..."}]}. '
                'Use only target_episode_key values present in target_episodes. '
                'If uncertain, return {"mappings":[]}.'
            ),
        },
        {
            'role': 'user',
            'content': json.dumps(prompt_payload, ensure_ascii=False, sort_keys=True),
        },
    ]


def _repair_mapping_parent_targets(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    submit_summary = parent_snapshot.get('submit_summary')
    arguments = submit_summary.get('arguments') if isinstance(submit_summary, dict) else None
    selections = arguments.get('episode_selections') if isinstance(arguments, dict) else None
    if isinstance(selections, list):
        for selection in selections:
            if not isinstance(selection, dict):
                continue
            keys = _string_list(selection.get('episode_keys'))
            titles = _string_list(selection.get('episode_titles'))
            width = max(len(keys), len(titles))
            for index in range(width):
                rows.append({
                    'source_episode_key': keys[index] if index < len(keys) else '',
                    'source_episode_title': titles[index] if index < len(titles) else '',
                })
    for source in (parent_snapshot.get('payload'), (parent_snapshot.get('dlq') or {}).get('payload')):
        if not isinstance(source, dict):
            continue
        selections = source.get('episode_selections')
        if not isinstance(selections, list):
            continue
        for selection in selections:
            if not isinstance(selection, dict):
                continue
            for key in _string_list(selection.get('episode_keys')):
                if not any(row.get('source_episode_key') == key for row in rows):
                    rows.append({'source_episode_key': key, 'source_episode_title': ''})
    return rows


def _string_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item).strip() for item in value if str(item or '').strip()]


def _llm_message_content(payload: Any) -> str:
    choices = payload.get('choices') if isinstance(payload, dict) else None
    if not isinstance(choices, list) or not choices:
        return ''
    first = choices[0]
    message = first.get('message') if isinstance(first, dict) else None
    content = message.get('content') if isinstance(message, dict) else None
    if isinstance(content, str):
        return content.strip()
    return ''


def _mcp_json(value: Any) -> Any:
    if isinstance(value, dict):
        content = value.get('content')
        if isinstance(content, list):
            parts = [
                item.get('text')
                for item in content
                if isinstance(item, dict) and isinstance(item.get('text'), str)
            ]
            if parts:
                try:
                    return json.loads('\n'.join(parts))
                except (TypeError, ValueError):
                    return value
        structured = value.get('structuredContent')
        if isinstance(structured, dict):
            return structured
        return value
    try:
        text = DEFAULT_RESULT_CODEC.text_from_result(value)
        return json.loads(text)
    except (TypeError, ValueError):
        return value


def _mcp_sites(value: Any) -> list[dict[str, Any]]:
    data = _mcp_json(value)
    raw_sites = data.get('sites') if isinstance(data, dict) else data
    if not isinstance(raw_sites, list):
        return []
    sites: list[dict[str, Any]] = []
    for item in raw_sites:
        if not isinstance(item, dict):
            continue
        try:
            site_index = int(item.get('site_index'))
        except (TypeError, ValueError):
            continue
        sites.append({**item, 'site_index': site_index})
    return sites


def _mcp_books(value: Any) -> list[dict[str, Any]]:
    data = _mcp_json(value)
    raw_books = data.get('books') if isinstance(data, dict) else data
    return [book for book in raw_books if isinstance(book, dict)] if isinstance(raw_books, list) else []


def _repair_parent_title(parent_snapshot: dict[str, Any]) -> str:
    for source in (
        parent_snapshot.get('payload'),
        (parent_snapshot.get('dlq') or {}).get('payload'),
    ):
        if not isinstance(source, dict):
            continue
        for key in ('book', 'title', 'name'):
            title = str(source.get(key) or '').strip()
            if title:
                return title
    submit_summary = parent_snapshot.get('submit_summary')
    arguments = submit_summary.get('arguments') if isinstance(submit_summary, dict) else None
    book_titles = arguments.get('book_titles') if isinstance(arguments, dict) else None
    if isinstance(book_titles, list):
        for title in book_titles:
            normalized = str(title or '').strip()
            if normalized:
                return normalized
    return ''


def _repair_parent_session_id(parent_snapshot: dict[str, Any]) -> str:
    for source in (
        parent_snapshot.get('payload'),
        (parent_snapshot.get('dlq') or {}).get('payload'),
    ):
        if isinstance(source, dict):
            session_id = str(source.get('session_id') or '').strip()
            if session_id:
                return session_id
    return ''


def _library_doctor_plan(max_missing_per_series: int) -> tuple[dict[str, Any], dict[str, Any]]:
    cache = lib_mgr.active_cache
    if not cache:
        raise HTTPException(503, {'code': 'library_unavailable', 'message': 'library is not loaded'})
    meta_map = resolve_book_meta_map(cache.backend)
    items = sorted(cache.books_index.values(), key=lambda row: row.mtime, reverse=True)
    books = library_books(items, 'time_desc', meta_map)
    plan = plan_library_doctor(books, max_missing_per_series=max_missing_per_series)
    return plan, {
        'book_count': len(books),
        'item_count': len(items),
        'ero': bool(getattr(lib_mgr, 'ero', False)),
    }


def _library_doctor_fingerprint(plan: dict[str, Any]) -> str:
    payload = {
        'schema_version': plan.get('schema_version'),
        'status': plan.get('status'),
        'issues': plan.get('issues') if isinstance(plan.get('issues'), list) else [],
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()


def _record_library_doctor_repair_plan(
    *,
    plan: dict[str, Any],
    library: dict[str, Any],
    phase: str,
) -> dict[str, Any]:
    fingerprint = _library_doctor_fingerprint(plan)
    existing = cgs_job_queue.find_payload_fingerprint(
        source='library_doctor',
        fingerprint=fingerprint,
        statuses={'needs_user'},
    )
    if existing is not None:
        return {
            'accepted': True,
            'queued': False,
            'status': existing['status'],
            'task_id': existing['task_id'],
            'reason': 'library_doctor_repair_plan',
            'plan': plan,
            'job': existing,
            'deduped': True,
        }
    snapshot = cgs_job_queue.record_needs_user_job(
        payload={
            'source': 'library_doctor',
            'fingerprint': fingerprint,
            'plan': plan,
            'library': library,
        },
        reason='library_doctor_repair_plan',
        phase=phase,
        message='本地书库扫描发现可解释修复计划，等待用户或 agent 处理',
        dlq={
            'action': 'await_repair_plan_review',
            'fingerprint': fingerprint,
            'plan': plan,
        },
    )
    return {
        'accepted': True,
        'queued': False,
        'status': snapshot['status'],
        'task_id': snapshot['task_id'],
        'reason': snapshot['error']['code'],
        'plan': plan,
        'job': snapshot,
        'deduped': False,
    }


async def _run_library_doctor_idle_maintenance() -> list[dict[str, Any]]:
    if cgs_job_queue.has_active_work():
        return [{'action': 'library_doctor_skipped', 'reason': 'queue_not_idle'}]
    if not lib_mgr.active_cache:
        return [{'action': 'library_doctor_skipped', 'reason': 'library_unavailable'}]
    plan, library = _library_doctor_plan(max_missing_per_series=20)
    if plan['status'] == 'clean':
        return [{'action': 'library_doctor_clean', 'issue_count': 0}]
    result = _record_library_doctor_repair_plan(
        plan=plan,
        library=library,
        phase='library_doctor_supervisor_scan',
    )
    return [
        {
            'action': 'library_doctor_existing_repair_plan' if result.get('deduped') else 'library_doctor_repair_plan',
            'task_id': result['task_id'],
            'issue_count': int(plan.get('issue_count') or 0),
            'deduped': bool(result.get('deduped')),
        }
    ]


async def cgs_mcp_chat_events(req: CgsMcpChatRequest) -> AsyncIterator[tuple[str, dict[str, Any]]]:
    """Thin route adapter: resolve the MCP endpoint, read the transport hooks
    (test-injection surface stays on this module), and delegate the turn to the
    agent loop. Prompt strings and the tool-calling cycle live in
    :mod:`backend.agent`, not here."""
    resolved_req = AttachedBookRequestResolver(attached_book_store, req).resolve()
    endpoint = await _mcp_endpoint()
    # R6 preflight: honor clear config intent (proxy / output handle) via the
    # existing /conf proxy before the agent turn. Non-config prompts skip this
    # entirely (no /conf calls).
    preflight = PreflightConfigRunner(
        resolved_req.prompt,
        get_conf=lambda: cgs_service.get('/conf'),
        post_conf=lambda payload: cgs_service.post('/conf', payload),
    )
    async for event, payload in preflight.run():
        yield event, payload
        if event == 'final' and not payload.get('success', True):
            return  # preflight failed -> stop, do not continue with stale settings
    client_factory = cgs_mcp_client_factory
    make_client = lambda ep: make_cgs_mcp_client(ep, client_factory)

    _configure_cgs_job_queue()

    app = CgsAgentApp(
        endpoint=endpoint,
        make_client=make_client,
        llm_transport=cgs_llm_transport,
        progress_reader=_read_cgs_progress,
    )
    queue_token = activate_cgs_job_queue(cgs_job_queue)
    try:
        async for event, payload in app.stream_turn(resolved_req):
            yield event, payload
    finally:
        reset_active_cgs_job_queue(queue_token)


@cgs_router.get('/')
async def cgs_availability():
    return await cgs_status()


@cgs_router.post('/start')
async def start_cgs(req: CgsStartRequest, x_secret: Optional[str] = Header(None)):
    return _unsupported_start_response()


@cgs_router.get('/status')
async def cgs_status():
    try:
        return await cgs_service.get('/status')
    except CgsServiceProxyError as exc:
        if exc.code in {'unconfigured', 'unavailable', 'timeout'}:
            return {
                'status': 'unavailable' if exc.code != 'unconfigured' else 'unconfigured',
                'configured': exc.code != 'unconfigured',
                'available': False,
                'reason': exc.message,
                'executable': None,
                'memory_persistent': True,
                'job': None,
            }
        _raise_proxy_error(exc)


@cgs_router.get('/status/wait')
async def cgs_status_wait(timeout: float = Query(default=25.0, ge=1.0, le=30.0)):
    deadline = time.monotonic() + timeout
    while True:
        status = await cgs_status()
        job = status.get('job')
        current = job.get('status') if isinstance(job, dict) else status.get('status')
        if current in {'completed', 'failed'} or time.monotonic() >= deadline:
            return status
        await asyncio.sleep(_CGS_STATUS_WAIT_POLL_SECONDS)


@cgs_router.get('/events')
async def cgs_events():
    try:
        return await cgs_service.get('/events')
    except CgsServiceProxyError as exc:
        if exc.code == 'unconfigured':
            return {'job_id': None, 'events': [], 'logs': []}
        _raise_proxy_error(exc)


@cgs_router.get('/diagnostics')
async def cgs_diagnostics():
    return _cgs_proxy_diagnostics()


@cgs_router.get('/llm/diagnostics')
async def cgs_llm_diagnostics(limit: int = Query(default=40, ge=1, le=80)):
    return default_llm_diagnostics.snapshot(limit)


@cgs_router.post('/work/reset')
async def cgs_reset_work_state():
    try:
        return await cgs_service.post('/work/reset')
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/mcp/attach-book')
async def cgs_mcp_attach_book(req: CgsAttachBookRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    return AttachedBookLibraryResolver.current(attached_book_store).create_attachment(req)


@cgs_router.post('/mcp/detach-book')
async def cgs_mcp_detach_book(req: CgsDetachBookRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    attached_book_store.detach(req.attach_book_id)
    return {'detached': True}


@cgs_router.get('/sites')
async def cgs_sites():
    try:
        data = await cgs_service.get('/sites')
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)
    sites = data.get('sites')
    if not isinstance(sites, list) or any(not isinstance(site, dict) for site in sites):
        raise HTTPException(502, {'code': 'invalid_response', 'message': 'CGS sites response must be a list'})
    return {'sites': sites}


@cgs_router.get('/conf')
async def cgs_conf():
    try:
        return await cgs_service.get('/conf')
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/conf')
async def update_cgs_conf(req: CgsConfRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    try:
        return await cgs_service.post(
            '/conf',
            {
                'downloaded_handle': req.downloaded_handle,
                'proxies': req.proxies,
                'sv_path': req.sv_path,
            },
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.get('/subscription/config')
async def cgs_subscription_config(customname: str = Query(default='default')):
    try:
        return await cgs_service.request('GET', '/subscription/config', params={'customname': customname})
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.put('/subscription/config')
async def update_cgs_subscription_config(req: CgsSubscriptionConfigRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    try:
        return await cgs_service.request('PUT', '/subscription/config', json=req.model_dump())
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/subscription/mode')
async def cgs_subscription_mode(req: CgsSubscriptionModeRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    try:
        return await cgs_service.post('/subscription/mode', req.model_dump())
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/subscription/broadcaster/books')
async def cgs_subscription_add_book(req: CgsSubscriptionBookRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    try:
        return await cgs_service.post('/subscription/broadcaster/books', req.model_dump())
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.patch('/subscription/broadcaster/books/{index}')
async def cgs_subscription_update_book(
    index: int,
    req: CgsSubscriptionBookPatchRequest,
    customname: str = Query(default='default'),
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    try:
        return await cgs_service.request(
            'PATCH',
            f'/subscription/broadcaster/books/{index}',
            params={'customname': customname},
            json=req.model_dump(exclude_none=True),
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.delete('/subscription/broadcaster/books/{index}')
async def cgs_subscription_remove_book(
    index: int,
    customname: str = Query(default='default'),
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    try:
        return await cgs_service.request(
            'DELETE',
            f'/subscription/broadcaster/books/{index}',
            params={'customname': customname},
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/subscription/broadcaster/share-card')
async def cgs_subscription_share_card(
    customname: str = Query(default='default'),
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    try:
        return await cgs_service.request(
            'POST',
            '/subscription/broadcaster/share-card',
            params={'customname': customname},
            json={},
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/subscription/subscriber/follows')
async def cgs_subscription_add_follow(req: CgsSubscriptionFollowRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    try:
        return await cgs_service.post('/subscription/subscriber/follows', req.model_dump())
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.patch('/subscription/subscriber/follows/{index}')
async def cgs_subscription_update_follow(
    index: int,
    req: CgsSubscriptionFollowPatchRequest,
    customname: str = Query(default='default'),
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    try:
        return await cgs_service.request(
            'PATCH',
            f'/subscription/subscriber/follows/{index}',
            params={'customname': customname},
            json=req.model_dump(exclude_none=True),
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.delete('/subscription/subscriber/follows/{index}')
async def cgs_subscription_remove_follow(
    index: int,
    customname: str = Query(default='default'),
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    try:
        return await cgs_service.request(
            'DELETE',
            f'/subscription/subscriber/follows/{index}',
            params={'customname': customname},
        )
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.get('/cover')
async def cgs_cover(url: str = Query(min_length=1)):
    endpoints = _service_endpoints()
    if not endpoints:
        raise HTTPException(503, {'code': 'unconfigured', 'message': _CGS_ENDPOINT_UNCONFIGURED_MESSAGE})
    last_error: HTTPException | None = None
    for index, endpoint in enumerate(endpoints):
        target_url = _normalize_cgs_cover_url(endpoint.base_url, url)
        headers = {}
        if endpoint.token:
            headers['Authorization'] = f'Bearer {endpoint.token}'
        try:
            async with httpx.AsyncClient(
                timeout=15.0,
                follow_redirects=False,
                transport=cgs_cover_transport,
            ) as client:
                response = await client.get(target_url, headers=headers)
        except httpx.TimeoutException as exc:
            last_error = HTTPException(
                504,
                {'code': 'cover_timeout', 'message': f'CGS cover request timed out: {exc}'},
            )
        except httpx.RequestError as exc:
            last_error = HTTPException(
                502,
                {'code': 'cover_fetch_failed', 'message': f'CGS cover request failed: {exc}'},
            )
        else:
            if response.status_code >= 400:
                last_error = HTTPException(
                    502,
                    {'code': 'cover_fetch_failed', 'message': f'CGS cover returned HTTP {response.status_code}'},
                )
            elif 300 <= response.status_code < 400:
                last_error = HTTPException(
                    502,
                    {'code': 'cover_redirect_unsupported', 'message': 'CGS cover redirect is not supported'},
                )
            else:
                content_type = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
                if not content_type.startswith('image/'):
                    last_error = HTTPException(
                        502,
                        {'code': 'invalid_cover_response', 'message': 'CGS cover response must be an image'},
                    )
                else:
                    return Response(
                        content=response.content,
                        media_type=content_type,
                        headers={'Cache-Control': 'public, max-age=3600'},
                    )
        if index == len(endpoints) - 1:
            raise last_error
    raise HTTPException(503, {'code': 'unconfigured', 'message': _CGS_ENDPOINT_UNCONFIGURED_MESSAGE})


@cgs_router.post('/search')
async def cgs_search(req: CgsSearchRequest, x_secret: Optional[str] = Header(None)):
    try:
        if req.reset_work:
            _require_secret(x_secret)
            await cgs_service.post('/work/reset')
        submit_job: dict[str, Any] | None = None
        if req.submit_book_keys:
            _require_secret(x_secret)
            if not req.session_id:
                raise HTTPException(
                    400,
                    {
                        'code': 'missing_session',
                        'message': 'session_id is required when submitting selected books',
                    },
                )
            submit_data = await cgs_service.post(
                '/submit-books', {'session_id': req.session_id, 'book_keys': req.submit_book_keys}
            )
            submit_job = submit_data.get('job')
        data = await cgs_service.post('/search', {'site': req.site, 'keyword': req.keyword, 'page': req.page})
        if submit_job is not None:
            data = {**data, 'submit_job': submit_job}
        return data
    except HTTPException:
        raise
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)


@cgs_router.post('/book-episodes')
async def cgs_book_episodes(req: CgsBookEpisodesRequest):
    try:
        data = await cgs_service.post('/book-episodes', {'session_id': req.session_id, 'book_key': req.book_key})
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)
    return _validate_book_episodes_response(data)


@cgs_router.get('/avatar')
async def cgs_avatar(url: str = Query(min_length=1)):
    target_url = _normalize_cgs_avatar_url(url)
    try:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True, transport=cgs_cover_transport) as client:
            response = await client.get(target_url)
    except httpx.TimeoutException as exc:
        raise HTTPException(504, {'code': 'avatar_timeout', 'message': f'CGS avatar request timed out: {exc}'}) from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, {'code': 'avatar_fetch_failed', 'message': f'CGS avatar request failed: {exc}'}) from exc

    if response.status_code >= 400:
        raise HTTPException(
            502,
            {'code': 'avatar_fetch_failed', 'message': f'CGS avatar returned HTTP {response.status_code}'},
        )

    content_type = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if not content_type.startswith('image/'):
        raise HTTPException(502, {'code': 'invalid_avatar_response', 'message': 'CGS avatar response must be an image'})

    return Response(
        content=response.content,
        media_type=content_type,
        headers={'Cache-Control': 'public, max-age=86400'},
    )


@cgs_router.post('/submit-books')
async def cgs_submit_books(req: CgsSubmitBooksRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    if not req.book_keys and not req.episode_selections:
        raise HTTPException(
            422,
            {
                'code': 'invalid_payload',
                'message': 'book_keys or episode_selections must not be empty',
            },
        )
    payload: dict[str, Any] = {'session_id': req.session_id, 'book_keys': req.book_keys}
    if req.episode_selections:
        payload['episode_selections'] = [selection.model_dump() for selection in req.episode_selections]
    if req.episode_select is not None:
        payload['episode_select'] = req.episode_select.model_dump()
    try:
        data = await cgs_service.post('/submit-books', payload)
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)
    return {'success': bool(data.get('submitted', True)), 'job': data.get('job') or data}


@cgs_router.post('/reader/completed')
async def cgs_reader_completed(req: CgsReaderCompletedRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    event_payload: dict[str, Any] = {
        'source': 'reader_completed',
        'book': req.book,
        'ep': req.ep,
        'device_id': req.device_id,
        'completed_at': req.completed_at or _utc_timestamp(),
        'max_next': req.max_next,
    }
    next_episode_keys = [str(key).strip() for key in req.next_episode_keys if str(key or '').strip()]
    mapped = bool(req.cgs_session_id and req.cgs_book_key and next_episode_keys)
    if req.auto_enqueue:
        taste_block = reader_auto_enqueue_block(
            task_snapshots=cgs_job_queue.list_snapshots(),
            book=req.book,
            cgs_book_key=req.cgs_book_key,
        )
        if taste_block is not None:
            snapshot = cgs_job_queue.record_needs_user_job(
                payload={
                    **event_payload,
                    'auto_enqueue': req.auto_enqueue,
                    'cgs_session_id': req.cgs_session_id,
                    'cgs_book_key': req.cgs_book_key,
                    'next_episode_keys': next_episode_keys,
                    'taste_memory_block': taste_block,
                },
                reason=str(taste_block['code']),
                phase='reader_taste_memory_guardrail',
                message=str(taste_block['message']),
                dlq={
                    'book': req.book,
                    'ep': req.ep,
                    'max_next': req.max_next,
                    'mapped': mapped,
                    'taste_memory': taste_block,
                },
            )
            return {
                'accepted': True,
                'queued': False,
                'status': snapshot['status'],
                'task_id': snapshot['task_id'],
                'reason': snapshot['error']['code'],
                'taste_memory': taste_block,
                'job': snapshot,
            }
    if req.auto_enqueue and mapped:
        submit_payload = {
            'session_id': str(req.cgs_session_id),
            'book_keys': [],
            'episode_selections': [
                {
                    'book_key': str(req.cgs_book_key),
                    'episode_keys': next_episode_keys,
                }
            ],
            'trigger': event_payload,
        }
        result = await cgs_job_queue.enqueue_submit(submit_payload)
        return {
            'accepted': True,
            'queued': True,
            'status': result['status'],
            'task_id': result['task_id'],
            'reason': 'mapped_reader_trigger',
            'job': result['job'],
        }
    mapping_failure: dict[str, Any] | None = None
    if req.auto_enqueue and req.cgs_session_id and req.cgs_book_key:
        try:
            data = await cgs_service.post(
                '/book-episodes',
                {'session_id': str(req.cgs_session_id), 'book_key': str(req.cgs_book_key)},
            )
            validated = _validate_book_episodes_response(data)
            plan = plan_reader_episode_redrive(
                parent_task_id='',
                parent_payload=event_payload,
                session_id=str(req.cgs_session_id),
                book_key=str(req.cgs_book_key),
                episodes=validated['episodes'],
            )
        except CgsServiceProxyError as exc:
            mapping_failure = {
                'isError': True,
                'code': 'book_episodes_unavailable',
                'message': exc.message,
                'upstream': {'status_code': exc.status_code, 'code': exc.code},
            }
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {'message': str(exc.detail)}
            mapping_failure = {
                'isError': True,
                'code': 'book_episodes_invalid_response',
                'message': str(detail.get('message') or 'CGS book-episodes response is invalid'),
                'upstream': detail,
            }
        else:
            if plan.get('success') is True:
                submit_payload = {
                    **plan['redrive_payload'],
                    'trigger': event_payload,
                    'mapping': {
                        'source': 'reader_completed_auto_plan',
                        'completed': plan['completed'],
                        'selected_episodes': plan['selected_episodes'],
                    },
                }
                result = await cgs_job_queue.enqueue_submit(submit_payload)
                return {
                    'accepted': True,
                    'queued': True,
                    'status': result['status'],
                    'task_id': result['task_id'],
                    'reason': 'auto_mapped_reader_trigger',
                    'mapping': plan,
                    'job': result['job'],
                }
            mapping_failure = plan
    reason = 'auto_enqueue_disabled' if not req.auto_enqueue else 'needs_episode_mapping'
    message = (
        '阅读完成事件已记录，等待用户或 agent 完成 CGS 章节映射'
        if reason == 'needs_episode_mapping'
        else '阅读完成事件已记录，自动下载未启用'
    )
    snapshot = cgs_job_queue.record_needs_user_job(
        payload={
            **event_payload,
            'auto_enqueue': req.auto_enqueue,
            'cgs_session_id': req.cgs_session_id,
            'cgs_book_key': req.cgs_book_key,
            'next_episode_keys': next_episode_keys,
        },
        reason=str((mapping_failure or {}).get('code') or reason),
        phase='reader_completed_trigger',
        message=message,
        dlq={
            'book': req.book,
            'ep': req.ep,
            'max_next': req.max_next,
            'mapped': mapped,
            'mapping_failure': mapping_failure,
        },
    )
    return {
        'accepted': True,
        'queued': False,
        'status': snapshot['status'],
        'task_id': snapshot['task_id'],
        'reason': snapshot['error']['code'],
        'job': snapshot,
    }


@cgs_router.get('/jobs')
async def cgs_jobs(x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    return {'tasks': cgs_job_queue.list_snapshots()}


@cgs_router.get('/jobs/supervisor')
async def cgs_jobs_supervisor(x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    return cgs_job_queue.supervisor_snapshot()


@cgs_router.get('/jobs/{task_id}')
async def cgs_job(task_id: str, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    snapshot = cgs_job_queue.snapshot(task_id)
    if snapshot is None:
        raise HTTPException(404, {'code': 'missing_task', 'message': f'missing CGS task: {task_id}'})
    return snapshot


@cgs_router.get('/jobs/{task_id}/events')
async def cgs_job_events(task_id: str, after: int = Query(default=0, ge=0), x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    events = cgs_job_queue.events(task_id, after=after)
    if events is None:
        raise HTTPException(404, {'code': 'missing_task', 'message': f'missing CGS task: {task_id}'})
    return {'task_id': task_id, 'events': events}


@cgs_router.post('/jobs/{task_id}/cancel')
async def cgs_cancel_job(
    task_id: str,
    req: CgsJobCancelRequest | None = None,
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    cgs_job_queue.set_store(_get_cgs_job_store())
    cancel_req = req or CgsJobCancelRequest()
    snapshot = await cgs_job_queue.cancel(
        task_id,
        reason=cancel_req.reason,
        message=cancel_req.message,
        remember=cancel_req.remember,
    )
    if snapshot is None:
        raise HTTPException(404, {'code': 'missing_task', 'message': f'missing CGS task: {task_id}'})
    return snapshot


@cgs_router.post('/jobs/{task_id}/redrive')
async def cgs_redrive_job(task_id: str, req: CgsJobRedriveRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    if not req.book_keys and not req.episode_selections:
        raise HTTPException(
            422,
            {
                'code': 'invalid_payload',
                'message': 'book_keys or episode_selections must not be empty',
            },
        )
    _configure_cgs_job_queue()
    payload: dict[str, Any] = {'session_id': req.session_id, 'book_keys': req.book_keys}
    if req.episode_selections:
        payload['episode_selections'] = [selection.model_dump() for selection in req.episode_selections]
    if req.episode_select is not None:
        payload['episode_select'] = req.episode_select.model_dump()
    result = await cgs_job_queue.redrive_needs_user(task_id, payload, reason=req.reason)
    if result is None:
        raise HTTPException(404, {'code': 'missing_task', 'message': f'missing CGS task: {task_id}'})
    if result.get('accepted') is not True:
        raise HTTPException(409, {'code': result.get('code') or 'redrive_not_allowed', 'message': result.get('message')})
    return result


@cgs_router.post('/jobs/{task_id}/repair-plan/redrive')
async def cgs_redrive_repair_plan(
    task_id: str,
    req: CgsRepairPlanRedriveRequest | None = None,
    x_secret: Optional[str] = Header(None),
):
    _require_secret(x_secret)
    repair_req = req or CgsRepairPlanRedriveRequest()
    _configure_cgs_job_queue()
    result = await cgs_job_queue.redrive_repair_plan(
        task_id,
        reason=repair_req.reason,
        approved_by=repair_req.approved_by,
        approve_model_proposal=repair_req.approve_model_proposal,
    )
    if result is None:
        raise HTTPException(404, {'code': 'missing_task', 'message': f'missing CGS task: {task_id}'})
    if result.get('accepted') is not True:
        raise HTTPException(409, {'code': result.get('code') or 'redrive_not_allowed', 'message': result.get('message')})
    return result


@cgs_router.post('/jobs/reap')
async def cgs_reap_jobs(x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue()
    return {'decisions': await cgs_job_queue.reap_failed_tasks()}


@cgs_router.post('/library/doctor/scan')
async def cgs_library_doctor_scan(req: CgsLibraryDoctorScanRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    _configure_cgs_job_queue(start_supervisor=False)
    try:
        if cgs_job_queue.has_active_work() and not req.force:
            return {
                'accepted': True,
                'queued': False,
                'status': 'skipped_busy',
                'reason': 'queue_not_idle',
                'supervisor': cgs_job_queue.supervisor_snapshot(),
            }
        plan, library = _library_doctor_plan(max_missing_per_series=req.max_missing_per_series)
        if plan['status'] == 'clean':
            return {
                'accepted': True,
                'queued': False,
                'status': 'clean',
                'plan': plan,
            }
        return _record_library_doctor_repair_plan(
            plan=plan,
            library=library,
            phase='library_doctor_scan',
        )
    finally:
        cgs_job_queue.start_supervisor()


@cgs_router.post('/repair-missing-pages')
async def cgs_repair_missing_pages(req: CgsRepairMissingPagesRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)
    payload: dict[str, Any] = {}
    if req.job_id is not None:
        payload['job_id'] = req.job_id
    try:
        data = await cgs_service.post('/repair-missing-pages', payload)
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)
    return {
        'success': bool(data.get('submitted', True)),
        'job_id': data.get('job_id'),
        'job': data.get('job') or data,
        'repairs': data.get('repairs') or [],
    }


@cgs_router.get('/mcp/status')
async def cgs_mcp_status():
    try:
        endpoint = await _mcp_endpoint()
        async with make_cgs_mcp_client(endpoint, cgs_mcp_client_factory) as client:
            tools = await client.list_tools()
    except CgsServiceProxyError as exc:
        _raise_proxy_error(exc)
    except Exception as exc:
        message = ExceptionCauseChain(exc).message()
        logger.error(f'CGS MCP status probe failed: {message}')
        raise HTTPException(503, {'code': 'mcp_unavailable', 'message': message}) from exc
    return {
        'status': 'online',
        'available': True,
        'tools': [tool['name'] for tool in tools],
    }


@cgs_router.post('/mcp/chat')
async def cgs_mcp_chat(req: CgsMcpChatRequest, x_secret: Optional[str] = Header(None)):
    _require_secret(x_secret)

    async def stream() -> AsyncIterator[str]:
        try:
            async for event, payload in cgs_mcp_chat_events(req):
                yield _sse_event(event, payload)
        except HTTPException as exc:
            payload = McpChatErrorPayload(exc.detail).payload()
            payload.setdefault('status_code', exc.status_code)
            yield _sse_event('error', payload)
            final_summary = CgsFinalSummaryFallbackBuilder(
                status_result={'status': 'failed', 'message': payload['message']},
                events_result=None,
                llm_summary=str(payload['message']),
                success=False,
            ).build()
            yield _sse_event('final', _mcp_failure_final_payload(payload['message'], final_summary, payload))
        except CgsServiceProxyError as exc:
            payload = McpChatErrorPayload({'code': exc.code, 'message': exc.message}).payload()
            yield _sse_event('error', payload)
            final_summary = CgsFinalSummaryFallbackBuilder(
                status_result={'status': 'failed', 'message': exc.message},
                events_result=None,
                llm_summary=exc.message,
                success=False,
            ).build()
            yield _sse_event('final', _mcp_failure_final_payload(exc.message, final_summary, payload))
        except Exception as exc:
            exception_payload = CgsChatExceptionPayload(exc)
            message = exception_payload.message()
            payload = exception_payload.payload()
            logger.error(f'CGS MCP chat failed: {message}')
            yield _sse_event('error', payload)
            final_summary = CgsFinalSummaryFallbackBuilder(
                status_result={'status': 'failed', 'message': message},
                events_result=None,
                llm_summary=message,
                success=False,
            ).build()
            yield _sse_event('final', _mcp_failure_final_payload(message, final_summary, payload))

    return StreamingResponse(
        stream(),
        media_type='text/event-stream',
        headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'},
    )
