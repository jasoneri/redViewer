#!/usr/bin/python
# -*- coding: utf-8 -*-
"""Comic Router - 漫画相关 API"""

import asyncio
import platform
from pathlib import Path
from fastapi import APIRouter, Query, HTTPException
from pydantic import BaseModel
from starlette.requests import Request
from starlette.responses import Response

from infra import backend
from core.logging import cleanup_log_files, is_valid_log_level, normalize_log_level
from utils import executor
from utils.file_handlers import execute_handle, cleanup_empty_dir
from utils.cbz_cache import get_cbz_cache
from api.schemas import not_found, no_content, bad_request, ErrorMessages, get_mime_type, validate_directory, ComicHandleRequest
from models import QuerySort
from core import lib_mgr, BooksAggregator
from storage import StorageBackendFactory
from api.routes.root import require_lock


index_router = APIRouter(prefix='/comic')


def resolve_within(root: Path, candidate: Path) -> Path:
    """解析 candidate 并确保其位于 root 之内，阻止 ``..`` / 绝对路径穿越。

    handle / cbz_image 的 book、ep 来自请求体或路径参数，属于不可信输入；
    未做约束时 ``book=".."`` 会让删除/移动操作作用到漫画库的父目录。
    """
    try:
        resolved_root = Path(root).resolve()
        resolved = Path(candidate).resolve()
    except (OSError, RuntimeError, ValueError):
        raise HTTPException(400, "无效的路径")
    # 必须是 root 内部的子路径；等于 root 本身也要拒绝——否则
    # book="book1" + ep=".."（或 book="" / "."）会把整个漫画库当成一本书删掉。
    if resolved == resolved_root or not resolved.is_relative_to(resolved_root):
        raise HTTPException(400, "无效的路径")
    return resolved


async def ensure_library_loaded():
    if not lib_mgr.active_path:
        await lib_mgr.switch_library(backend.config.comic_path)


@index_router.get("/")
async def get_books(request: Request, sort: str = Query(None)):
    await ensure_library_loaded()
    cache = lib_mgr.active_cache
    if not cache or not cache.books_index:
        return no_content()
    books = list(cache.books_index.values())
    qs = QuerySort(sort or "time_desc")
    if qs.func == 'name':
        qs.check_name(books)
    return BooksAggregator(sorted(books, key=qs.sort_key, reverse=qs.reverse)).to_result()


class ConfContent(BaseModel):
    path: str | None = None
    kemono_path: str | None = None
    log_level: str | None = None


@index_router.get("/conf")
async def get_conf():
    return {
        "path": str(backend.config.comic_path),
        "path_configured": backend.config.is_path_configured,
        "kemono_path": str(backend.config.kemono_path) if backend.config.kemono_path else "",
        "log_level": backend.config.log_level,
        "log_level_restart_required": True,
    }


@index_router.post("/conf")
@require_lock("config_path")
async def update_conf(conf_content: ConfContent):
    if not backend.config.is_writable():
        raise HTTPException(403, "云平台模式下不支持修改配置")
    updates = {}
    if conf_content.log_level is not None:
        if not is_valid_log_level(conf_content.log_level):
            raise HTTPException(400, "log_level 必须是 trace/debug/info/warning/error/critical 之一")
        updates['log_level'] = normalize_log_level(conf_content.log_level).lower()
    if not conf_content.path:
        if conf_content.kemono_path:
            if error := validate_directory(Path(conf_content.kemono_path)):
                return error
            updates['kemono_path'] = conf_content.kemono_path
        if updates:
            backend.config.update(**updates)
            return {"message": "update conf successfully", "restart_required": 'log_level' in updates}
        return bad_request("配置内容不能为空")
    path = Path(conf_content.path)
    if error := validate_directory(path):
        return error
    if conf_content.kemono_path:
        if error := validate_directory(Path(conf_content.kemono_path)):
            return error
    
    books_status = StorageBackendFactory.check_path_books(path)
    if not books_status["ero0"] and not books_status["ero1"]:
        return bad_request("路径下没有找到任何书籍，请检查路径是否正确")
    
    updates['path'] = conf_content.path
    if conf_content.kemono_path:
        updates['kemono_path'] = conf_content.kemono_path
    backend.config.update(**updates)
    if hasattr(backend.config, 'check_cbz_mode'):
        backend.config.check_cbz_mode()
    main_loop = asyncio.get_running_loop()
    await lib_mgr.switch_library(backend.config.comic_path, main_loop, ero=lib_mgr.ero)
    
    current_has = books_status["ero1"] if lib_mgr.ero else books_status["ero0"]
    other_has = books_status["ero0"] if lib_mgr.ero else books_status["ero1"]
    if current_has:
        return {"message": "update conf and switched library successfully", "restart_required": 'log_level' in updates}
    if other_has:
        mode_hint = "非ero" if lib_mgr.ero else "ero"
        return {"message": f"路径已更新，当前模式无书籍，请切换到{mode_hint}模式", "switch_ero": not lib_mgr.ero}
    return no_content()


@index_router.post("/logs/cleanup")
async def cleanup_logs():
    result = cleanup_log_files()
    if result["failed"]:
        raise HTTPException(500, {"message": "cleanup logs failed", "failed": result["failed"]})
    return {"message": "cleanup logs successfully", **result}


SYSTEM_DIRS = {'$Recycle.Bin', 'System Volume Information', '$RECYCLE.BIN', 'Recovery', 'ProgramData', 'Windows', 'Config.Msi'}


@index_router.get("/filesystem")
async def list_filesystem(path: str = None):
    is_win = platform.system() == "Windows"
    roots = [f"{d}:\\" for d in __import__('string').ascii_uppercase if Path(f"{d}:\\").exists()] if is_win else ["/"]
    p = Path(path) if path else backend.config.comic_path
    if not p.exists() or not p.is_dir():
        return {"error": "路径不存在", "roots": roots}
    def is_valid(item):
        try:
            return item.is_dir() and not item.name.startswith(('.', '$')) and item.name not in SYSTEM_DIRS and next(item.iterdir(), True)
        except PermissionError:
            return False
    # 生成路径分段
    segments, cur = [], p
    while cur != cur.parent:
        segments.insert(0, {"path": str(cur), "name": cur.name or str(cur)})
        cur = cur.parent
    segments.insert(0, {"path": str(cur), "name": str(cur)})
    try:
        dirs = sorted(item.name for item in p.iterdir() if is_valid(item))
    except PermissionError:
        return {"error": "无权限访问", "roots": roots}
    return {"current": str(p), "parent": str(p.parent) if p.parent != p else None, "directories": dirs, "roots": roots, "path_segments": segments}


@index_router.post("/force_rescan")
@require_lock("force_rescan")
async def force_rescan():
    await ensure_library_loaded()
    result = await lib_mgr.force_rescan(asyncio.get_running_loop())
    return bad_request(result) if "error" in result else result


@index_router.get("/switch_ero")
async def get_ero_status():
    return lib_mgr.ero


@index_router.post("/switch_ero")
@require_lock("switch_doujin")
async def switch_ero(enable: bool = True):
    await lib_mgr.switch_library(backend.config.comic_path, asyncio.get_running_loop(), ero=enable)
    return {"ero": enable, "scan_path": str(lib_mgr.active_cache.scan_path)}


@index_router.get("/{book_name}")
async def get_book(request: Request, book_name: str, ep: str = None, hard_refresh: bool = False):
    pages_obj = await lib_mgr.active_pages_handler.get_pages(book_name, ep, hard_refresh)
    if not pages_obj or not pages_obj.get("pages"):
        return not_found(ErrorMessages.book_not_exist(book_name))
    return pages_obj.get("pages")


def _handle_and_cleanup(book_path: Path, handle_type: str, dest: Path, series_dir: Path):
    execute_handle(handle_type, book_path, dest)
    cleanup_empty_dir(series_dir)


@index_router.post("/handle")
@require_lock("book_handle")
async def handle(request: Request, book: ComicHandleRequest):
    cache = lib_mgr.active_cache
    if not cache.backend.supports_static_mount():
        raise HTTPException(400, "当前存储后端不支持本地操作")
    book_name, ep_name = book.book, book.ep or ""
    book_path = resolve_within(cache.scan_path, cache.backend.build_handle_path(cache.scan_path, book_name, ep_name))
    if not book_path.exists():
        return not_found(ErrorMessages.book_not_exist(book_name))
    cache.backend.invalidate_book_cache(book_path)
    series_dir = resolve_within(cache.scan_path, book_path.parent) if ep_name else None
    dest = resolve_within(cache.backend.build_save_path("", ""),
                          cache.backend.build_save_path(book_name, book_path.name if ep_name else ""))
    lp = asyncio.get_event_loop()
    lp.run_in_executor(executor, _handle_and_cleanup, book_path, book.handle, dest, series_dir)
    cache.set_handle(book_name, ep_name, book.handle)
    return {"book": book_name, "ep": book.ep, "handled": f"{book.handle}d"}


@index_router.get("/cbz_image/{book_name}/{image_path:path}")
async def get_cbz_image(book_name: str, image_path: str):
    scan_path = lib_mgr.active_cache.scan_path
    if book_name.lower().endswith('.cbz'):
        cbz_path = scan_path / book_name[:-4] / book_name
    else:
        cbz_path = scan_path / book_name / image_path.split('/')[0]
    cbz_path = resolve_within(scan_path, cbz_path)
    if not cbz_path.is_file() or cbz_path.suffix.lower() != '.cbz':
        return not_found("CBZ file not found")
    image_data = await asyncio.get_event_loop().run_in_executor(executor, get_cbz_cache().extract_image, cbz_path, image_path)
    if image_data is None:
        return not_found("Image not found in CBZ")
    return Response(content=image_data, media_type=get_mime_type(Path(image_path).suffix.lower()))
