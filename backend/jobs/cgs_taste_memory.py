"""Taste-memory guardrails for CGS automatic background work."""

from __future__ import annotations

from typing import Any

_CANCEL_REASONS_THAT_BLOCK_AUTO_ENQUEUE = {'manual_pause', 'not_interested'}


def _reader_payload(payload: dict[str, Any]) -> dict[str, Any] | None:
    trigger = payload.get('trigger')
    if isinstance(trigger, dict) and trigger.get('source') == 'reader_completed':
        return trigger
    if payload.get('source') == 'reader_completed':
        return payload
    return None


def _payload_cgs_book_key(payload: dict[str, Any], reader_payload: dict[str, Any]) -> str:
    direct_key = str(payload.get('cgs_book_key') or reader_payload.get('cgs_book_key') or '').strip()
    if direct_key:
        return direct_key
    selections = payload.get('episode_selections')
    if not isinstance(selections, list) or len(selections) != 1:
        return ''
    selection = selections[0]
    if not isinstance(selection, dict):
        return ''
    return str(selection.get('book_key') or '').strip()


def _matches_reader_book(
    *,
    payload: dict[str, Any],
    reader_payload: dict[str, Any],
    book: str,
    cgs_book_key: str,
) -> bool:
    if str(reader_payload.get('book') or '').strip() != book:
        return False
    payload_cgs_book_key = _payload_cgs_book_key(payload, reader_payload)
    if cgs_book_key and payload_cgs_book_key and payload_cgs_book_key != cgs_book_key:
        return False
    return True


def reader_auto_enqueue_block(
    *,
    task_snapshots: list[dict[str, Any]],
    book: str,
    cgs_book_key: str | None = None,
) -> dict[str, Any] | None:
    normalized_book = book.strip()
    normalized_cgs_book_key = str(cgs_book_key or '').strip()
    if not normalized_book:
        return None
    for task in task_snapshots:
        payload = task.get('payload')
        if not isinstance(payload, dict):
            continue
        reader_payload = _reader_payload(payload)
        if reader_payload is None:
            continue
        if not _matches_reader_book(
            payload=payload,
            reader_payload=reader_payload,
            book=normalized_book,
            cgs_book_key=normalized_cgs_book_key,
        ):
            continue
        error = task.get('error')
        code = str(error.get('code') or '') if isinstance(error, dict) else ''
        if payload.get('auto_enqueue') is False and code == 'auto_enqueue_disabled':
            return {
                'blocked': True,
                'code': 'taste_memory_auto_enqueue_opt_out',
                'message': '用户此前对这本书关闭过阅读后自动下载，本次自动入队已停止',
                'book': normalized_book,
                'cgs_book_key': normalized_cgs_book_key,
                'evidence_task_id': task.get('task_id'),
                'evidence_reason': code,
            }
        dlq = task.get('dlq')
        if not isinstance(dlq, dict):
            continue
        cancel_reason = str(dlq.get('reason') or '').strip()
        if (
            task.get('status') == 'cancelled'
            and dlq.get('action') == 'cancelled_by_user'
            and dlq.get('remember') is not False
            and cancel_reason in _CANCEL_REASONS_THAT_BLOCK_AUTO_ENQUEUE
        ):
            return {
                'blocked': True,
                'code': 'taste_memory_auto_enqueue_opt_out',
                'message': '用户此前取消过这本书的自动下载，本次自动入队已停止',
                'book': normalized_book,
                'cgs_book_key': normalized_cgs_book_key,
                'evidence_task_id': task.get('task_id'),
                'evidence_reason': cancel_reason,
            }
    return None
