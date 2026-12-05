#!/usr/bin/python
# -*- coding: utf-8 -*-
"""API Module - FastAPI 应用初始化"""

import asyncio
import fnmatch
import os
from urllib.parse import urlparse
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, Response
from starlette.middleware.cors import CORSMiddleware
from starlette.staticfiles import StaticFiles

from infra import backend
from core import lib_mgr
from storage import StorageBackendFactory
from api.routes.comic import index_router
from api.routes.cgs import cgs_router
from api.routes.mobile import mobile_router
from api.routes.root import root_router, api_config_router
from infra.lan_discovery import LanDiscoveryResponder
from utils.cbz_cache import close_cbz_cache

staticFiles = None


class MobileStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope) -> Response:
        response = await super().get_response(path, scope)
        response.headers.setdefault("Access-Control-Allow-Origin", "*")
        response.headers.setdefault("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        response.headers.setdefault("Access-Control-Allow-Headers", "*")
        return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    main_loop = asyncio.get_running_loop()
    await lib_mgr.switch_library(backend.config.comic_path, main_loop)
    lan_discovery = LanDiscoveryResponder(int(os.getenv("RV_PORT", "12345")))
    lan_discovery.start()
    yield
    lan_discovery.stop()
    if lib_mgr.observer and lib_mgr.observer.is_alive():
        lib_mgr.observer.stop()
        lib_mgr.observer.join()
    close_cbz_cache()
    from api.routes.cgs import cgs_service
    await cgs_service.aclose()


def create_app() -> FastAPI:
    app = FastAPI(
        title="rV", description="https://github.com/jasoneri/redViewer", version="1.6.0",
        docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None, lifespan=lifespan
    )
    register_cors(app)
    register_static_file(app)
    register_router(app)
    register_hook(app)
    return app


def register_static_file(app: FastAPI) -> None:
    global staticFiles
    storage = StorageBackendFactory.create(backend.config.comic_path)
    if storage.supports_static_mount():
        staticFiles = MobileStaticFiles(directory=str(backend.config.comic_path))
        app.mount("/static", staticFiles, name="static")
    kemono_path = backend.config.kemono_path
    if kemono_path and kemono_path.exists():
        app.mount("/static_kemono", MobileStaticFiles(directory=str(kemono_path)), name="static_kemono")


def register_router(app: FastAPI) -> None:
    app.include_router(index_router, prefix="", tags=['comic'])
    kemono_path = backend.config.kemono_path
    if kemono_path and kemono_path.exists():
        from api.routes.kemono import index_router as kemono_index_router
        app.include_router(kemono_index_router, prefix="", tags=['kemono'])
    app.include_router(api_config_router, prefix="", tags=['api'])
    app.include_router(root_router, prefix="", tags=['root'])
    app.include_router(cgs_router, prefix="", tags=['root'])
    app.include_router(mobile_router, prefix="", tags=['mobile'])


def register_cors(app: FastAPI) -> None:
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=True, allow_methods=["*"], allow_headers=["*"])


def check_whitelist(value: str, whitelist: list) -> bool:
    """仅按配置的模式匹配。

    用于**转发来的**客户端地址（由本地代理写入 X-Forwarded-For），以及任何
    可被客户端伪造的取值：不能给回环地址开无条件后门。
    """
    normalized = (value or "").strip().lower()
    return any(fnmatch.fnmatch(normalized, (p or "").strip().lower()) for p in whitelist)


# 直连对端是本机时才可能是"本机用户"；IPv4-mapped 回环也算。
_LOOPBACK_PEERS = {"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"}


def check_peer_whitelist(value: str, whitelist: list) -> bool:
    """直连对端地址：回环无条件放行（本机访问），其余按模式匹配。"""
    normalized = (value or "").strip().lower()
    if normalized in _LOOPBACK_PEERS:
        return True
    return check_whitelist(normalized, whitelist)


def resolve_client_ip(peer_ip: str, headers) -> str:
    """返回用于白名单判断的客户端 IP。

    仅当直连对端是回环地址时才采信转发头；否则转发头可被任意客户端伪造，
    ``X-Forwarded-For: 127.0.0.1`` 会直接绕过白名单。

    注意：这只在**本地反向代理会覆写** X-Forwarded-For 时才是安全的。桌面端
    ``deploy/tauri/src-tauri/src/webserver.rs`` 必须用真实对端地址覆盖该头
    （而不是透传客户端自带的值），否则所有经 0.0.0.0:8080 进来的 LAN 客户端
    都会以 127.0.0.1 的身份出现。
    """
    peer_ip = (peer_ip or "").strip().lower()
    if peer_ip in _LOOPBACK_PEERS:
        xff = headers.get("x-forwarded-for", "")
        cf_ip = headers.get("cf-connecting-ip", "")
        return (xff.split(",")[0].strip() or cf_ip or peer_ip).strip().lower()
    return peer_ip


def is_client_allowed(
    peer_ip: str,
    headers,
    whitelist: list,
    *,
    allow_origin_host: bool = False,
) -> bool:
    """白名单决策：直连用对端地址，经本地代理转发则用代理写入的真实地址。

    allow_origin_host 仅在云端部署模式开启：云端访客经平台反代进来，对端地址是
    机房 IP，与域名白名单永远不匹配，必须允许按请求的 Origin/Referer 域名放行。
    桌面本地模式保持严格，不采信客户端可伪造的 Origin 头。
    """
    peer_ip = (peer_ip or "").strip().lower()
    if allow_origin_host:
        origin_header = (headers.get("origin") or headers.get("referer") or "").strip().lower()
        if origin_header:
            parsed = urlparse(origin_header)
            origin_host = (parsed.hostname or "").strip().lower()
            if origin_host and check_whitelist(origin_host, whitelist):
                return True
    client_ip = resolve_client_ip(peer_ip, headers)
    forwarded = "x-forwarded-for" in headers or "cf-connecting-ip" in headers
    if peer_ip not in _LOOPBACK_PEERS:
        # 非本地反代直连：转发头可伪造，始终按真实对端判断。
        return check_peer_whitelist(peer_ip, whitelist)
    if forwarded:
        # 有转发头就不再因 peer 是回环而自动放行；但真实本机 XFF 仍保持兼容。
        if client_ip in _LOOPBACK_PEERS:
            return "x-forwarded-for" in headers
        return check_whitelist(client_ip, whitelist)
    return check_peer_whitelist(peer_ip, whitelist)


def register_hook(app: FastAPI) -> None:
    @app.middleware("http")
    async def logger_request(request: Request, call_next) -> Response:
        whitelist = backend.config.whitelist
        if whitelist:
            peer_ip = (request.client.host if request.client else "") or ""
            # 本地模式：Origin 头客户端可任意伪造，不作为放行依据。
            # 云端模式：访客经平台反代进入，对端是机房 IP，只允许按域名白名单放行。
            if not is_client_allowed(
                peer_ip,
                request.headers,
                whitelist,
                allow_origin_host=backend.is_cloud_mode(),
            ):
                return Response(status_code=403, content="Access denied")
        response = await call_next(request)
        if staticFiles and request.url.path.startswith("/comic/conf") and request.method == "POST" and response.status_code in (200, 204):
            staticFiles.directory = str(backend.config.comic_path)
            staticFiles.all_directories = staticFiles.get_directories(staticFiles.directory, None)
        return response
