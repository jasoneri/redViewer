"""Deterministic reader-completion to CGS episode mapping."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import Any


def plan_reader_episode_redrive(
    *,
    parent_task_id: str,
    parent_payload: dict[str, Any],
    session_id: str,
    book_key: str,
    episodes: Any,
    max_next: Any = None,
) -> dict[str, Any]:
    completed_ep = str(parent_payload.get('ep') or '').strip()
    if not completed_ep:
        return {'isError': True, 'code': 'missing_completed_episode', 'message': 'Parent reader task has no completed ep'}

    max_next_result = _reader_redrive_max_next(parent_payload, max_next)
    if isinstance(max_next_result, dict):
        return max_next_result
    episodes_result = _reader_redrive_episodes(episodes)
    if isinstance(episodes_result, dict) and episodes_result.get('isError'):
        return episodes_result

    completed_matches = _reader_completed_matches(completed_ep, episodes_result)
    if len(completed_matches) != 1:
        return {
            'isError': True,
            'code': 'episode_mapping_ambiguous' if completed_matches else 'episode_mapping_missing',
            'message': 'Completed reader episode did not map to exactly one CGS episode',
            'parent_task_id': parent_task_id,
            'completed_ep': completed_ep,
            'matches': completed_matches,
            'candidates': [
                {'episode_key': item['episode_key'], 'idx': item['idx'], 'name': item['name']}
                for item in episodes_result[:8]
            ],
        }

    completed = completed_matches[0]
    selected = _reader_next_episodes(completed, episodes_result, max_next_result)
    if not selected:
        return {
            'isError': True,
            'code': 'no_next_episodes',
            'message': 'No following CGS episodes are available after the completed reader episode',
            'parent_task_id': parent_task_id,
            'completed_ep': completed_ep,
            'completed': completed,
        }

    episode_keys = [item['episode_key'] for item in selected]
    episode_selections = [{'book_key': book_key, 'episode_keys': episode_keys}]
    redrive_payload = {
        'session_id': session_id,
        'book_keys': [],
        'episode_selections': episode_selections,
    }
    return {
        'success': True,
        'parent_task_id': parent_task_id,
        'session_id': session_id,
        'book_key': book_key,
        'completed_ep': completed_ep,
        'max_next': max_next_result,
        'completed': completed,
        'selected_episodes': selected,
        'episode_selections': episode_selections,
        'redrive_payload': redrive_payload,
        'reason': 'reader_episode_mapping_resolved',
    }


def _reader_redrive_max_next(parent_payload: dict[str, Any], override: Any = None) -> int | dict[str, Any]:
    raw_value = parent_payload.get('max_next') or 1 if override is None else override
    try:
        max_next = int(raw_value)
    except (TypeError, ValueError):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'max_next must be an integer'}
    if max_next < 1 or max_next > 5:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'max_next must be between 1 and 5'}
    return max_next


def _reader_redrive_episodes(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
    if not isinstance(value, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes must be a list'}
    episodes: list[dict[str, Any]] = []
    for position, item in enumerate(value):
        if not isinstance(item, dict):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes items must be objects'}
        episode_key = str(item.get('episode_key') or '').strip()
        name = str(item.get('name') or '').strip()
        if not episode_key or 'idx' not in item or not name:
            return {
                'isError': True,
                'code': 'invalid_payload',
                'message': 'episodes items must include episode_key, idx, and name',
            }
        episodes.append({
            'episode_key': episode_key,
            'idx': item.get('idx'),
            'name': name,
            'position': position,
        })
    if not episodes:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes must not be empty'}
    return episodes


def _reader_completed_matches(completed_ep: str, episodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized_ep = _normalize_episode_label(completed_ep)
    numeric_ep = _episode_number(completed_ep)
    name_matches = [
        item for item in episodes
        if _normalize_episode_label(item['name']) == normalized_ep
    ]
    if name_matches:
        return name_matches
    if numeric_ep is None:
        return []
    return [
        item for item in episodes
        if _decimal_from_value(item.get('idx')) == numeric_ep
    ]


def _reader_next_episodes(
    completed: dict[str, Any],
    episodes: list[dict[str, Any]],
    max_next: int,
) -> list[dict[str, Any]]:
    completed_idx = _decimal_from_value(completed.get('idx'))
    indexed_items = [
        (idx, item)
        for item in episodes
        if (idx := _decimal_from_value(item.get('idx'))) is not None
    ]
    if completed_idx is not None and len(indexed_items) == len(episodes):
        return [
            item for _, item in sorted(indexed_items, key=lambda pair: (pair[0], int(pair[1]['position'])))
            if _decimal_from_value(item.get('idx')) is not None
            and _decimal_from_value(item.get('idx')) > completed_idx
        ][:max_next]
    completed_position = int(completed['position'])
    return [item for item in episodes if int(item['position']) > completed_position][:max_next]


def _normalize_episode_label(value: str) -> str:
    return re.sub(r'\s+', '', value).casefold()


def _episode_number(value: str) -> Decimal | None:
    match = re.search(r'\d+(?:\.\d+)?', value)
    if not match:
        return None
    return _decimal_from_value(match.group(0))


def _decimal_from_value(value: Any) -> Decimal | None:
    try:
        return Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        return None
