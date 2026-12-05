"""Deterministic repair redrive planning for CGS background jobs."""

from __future__ import annotations

import re
from typing import Any, Literal

CgsRepairAction = Literal['retry_other_site', 'retry_split']

_MAX_REPAIR_EPISODES = 20
_MAX_SPLIT_GROUP_SIZE = 5


def plan_repair_redrive(
    *,
    parent_task_id: str,
    parent_snapshot: dict[str, Any],
    session_id: str,
    action: str,
    book_key: str,
    episodes: Any = None,
    episode_keys: Any = None,
    split_groups: Any = None,
    max_group_size: Any = None,
) -> dict[str, Any]:
    if parent_snapshot.get('status') != 'needs_user':
        return {
            'isError': True,
            'code': 'redrive_not_allowed',
            'message': 'Only needs_user CGS repair tasks can be planned for redrive',
            'parent': parent_snapshot,
        }
    normalized_action = action.strip()
    if normalized_action not in {'retry_other_site', 'retry_split'}:
        return {
            'isError': True,
            'code': 'invalid_repair_action',
            'message': 'action must be retry_other_site or retry_split',
            'parent_task_id': parent_task_id,
        }
    if normalized_action == 'retry_other_site':
        return _plan_retry_other_site(
            parent_task_id=parent_task_id,
            parent_snapshot=parent_snapshot,
            session_id=session_id,
            book_key=book_key,
            episodes=episodes,
            episode_keys=episode_keys,
        )
    return _plan_retry_split(
        parent_task_id=parent_task_id,
        parent_snapshot=parent_snapshot,
        session_id=session_id,
        book_key=book_key,
        episodes=episodes,
        episode_keys=episode_keys,
        split_groups=split_groups,
        max_group_size=max_group_size,
    )


def _plan_retry_other_site(
    *,
    parent_task_id: str,
    parent_snapshot: dict[str, Any],
    session_id: str,
    book_key: str,
    episodes: Any,
    episode_keys: Any,
) -> dict[str, Any]:
    normalized_book_key = book_key.strip()
    if not normalized_book_key:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}
    episodes_result = _repair_episodes(episodes)
    if isinstance(episodes_result, dict) and episodes_result.get('isError'):
        return episodes_result
    keys_result = _repair_episode_keys(episode_keys)
    if isinstance(keys_result, dict) and keys_result.get('isError'):
        if episode_keys not in (None, []):
            return keys_result
        keys_result = _episode_keys_from_parent_titles(parent_snapshot, episodes_result)
        if isinstance(keys_result, dict) and keys_result.get('isError'):
            return keys_result
    selected_result = _select_episodes(episodes_result, keys_result)
    if isinstance(selected_result, dict) and selected_result.get('isError'):
        return selected_result
    episode_selections = [{'book_key': normalized_book_key, 'episode_keys': keys_result}]
    redrive_payload = {
        'session_id': session_id,
        'book_keys': [],
        'episode_selections': episode_selections,
    }
    return {
        'success': True,
        'parent_task_id': parent_task_id,
        'session_id': session_id,
        'action': 'retry_other_site',
        'book_key': normalized_book_key,
        'selected_episodes': selected_result,
        'episode_selections': episode_selections,
        'redrive_payload': redrive_payload,
        'reason': 'repair_retry_other_site_planned',
        'mapping_source': 'parent_submit_summary' if episode_keys in (None, []) else 'explicit_episode_keys',
    }


def _plan_retry_split(
    *,
    parent_task_id: str,
    parent_snapshot: dict[str, Any],
    session_id: str,
    book_key: str,
    episodes: Any,
    episode_keys: Any,
    split_groups: Any,
    max_group_size: Any,
) -> dict[str, Any]:
    group_size_result = _split_group_size(max_group_size)
    if isinstance(group_size_result, dict):
        return group_size_result
    groups_result = _explicit_split_groups(split_groups)
    if isinstance(groups_result, dict) and groups_result.get('isError'):
        return groups_result
    selected_by_group: list[list[dict[str, Any]]] = []
    split_source = 'explicit_split_groups'
    if groups_result is None:
        keys_result = _repair_episode_keys(episode_keys)
        if isinstance(keys_result, dict) and keys_result.get('isError') and episode_keys in (None, []):
            groups_result = _parent_split_groups(parent_snapshot, group_size_result)
            if isinstance(groups_result, dict) and groups_result.get('isError'):
                return groups_result
            selected_by_group = [[] for _ in groups_result]
            split_source = 'parent_payload'
        else:
            if isinstance(keys_result, dict) and keys_result.get('isError'):
                return keys_result
            normalized_book_key = book_key.strip()
            if not normalized_book_key:
                return {'isError': True, 'code': 'invalid_payload', 'message': 'book_key is required'}
            episodes_result = _repair_episodes(episodes)
            if isinstance(episodes_result, dict) and episodes_result.get('isError'):
                return episodes_result
            selected_result = _select_episodes(episodes_result, keys_result)
            if isinstance(selected_result, dict) and selected_result.get('isError'):
                return selected_result
            groups_result = [
                {'book_key': normalized_book_key, 'episode_keys': keys_result[index:index + group_size_result]}
                for index in range(0, len(keys_result), group_size_result)
            ]
            selected_by_group = [
                selected_result[index:index + group_size_result]
                for index in range(0, len(selected_result), group_size_result)
            ]
            split_source = 'explicit_episode_keys'
    else:
        for group in groups_result:
            if len(group['episode_keys']) > group_size_result:
                return {
                    'isError': True,
                    'code': 'split_group_too_large',
                    'message': f'split group size must be at most {group_size_result}',
                    'parent_task_id': parent_task_id,
                    'group': group,
                }
        selected_by_group = [[] for _ in groups_result]

    redrive_payloads = [
        {
            'session_id': session_id,
            'book_keys': [],
            'episode_selections': [group],
        }
        for group in groups_result
    ]
    return {
        'success': True,
        'parent_task_id': parent_task_id,
        'session_id': session_id,
        'action': 'retry_split',
        'max_group_size': group_size_result,
        'split_groups': groups_result,
        'split_source': split_source,
        'selected_episode_groups': selected_by_group,
        'redrive_payloads': redrive_payloads,
        'reason': 'repair_retry_split_planned',
    }


def _repair_episodes(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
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


def _repair_episode_keys(value: Any) -> list[str] | dict[str, Any]:
    if not isinstance(value, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episode_keys must be a list'}
    keys = [str(item).strip() for item in value if str(item or '').strip()]
    if not keys:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episode_keys must not be empty'}
    if len(keys) > _MAX_REPAIR_EPISODES:
        return {
            'isError': True,
            'code': 'too_many_repair_episodes',
            'message': f'episode_keys must include at most {_MAX_REPAIR_EPISODES} items',
        }
    if len(set(keys)) != len(keys):
        return {'isError': True, 'code': 'duplicate_episode_keys', 'message': 'episode_keys must be unique'}
    return keys


def _select_episodes(episodes: list[dict[str, Any]], keys: list[str]) -> list[dict[str, Any]] | dict[str, Any]:
    by_key = {item['episode_key']: item for item in episodes}
    missing = [key for key in keys if key not in by_key]
    if missing:
        return {
            'isError': True,
            'code': 'repair_episode_key_missing',
            'message': 'episode_keys must come from cgs_list_book_episodes for the selected book_key',
            'missing': missing,
            'candidates': [
                {'episode_key': item['episode_key'], 'idx': item['idx'], 'name': item['name']}
                for item in episodes[:12]
            ],
        }
    return [by_key[key] for key in keys]


def _episode_keys_from_parent_titles(
    parent_snapshot: dict[str, Any],
    episodes: list[dict[str, Any]],
) -> list[str] | dict[str, Any]:
    targets = _parent_episode_title_targets(parent_snapshot)
    if isinstance(targets, dict) and targets.get('isError'):
        return targets
    by_normalized_name: dict[str, list[dict[str, Any]]] = {}
    by_number: dict[int, list[dict[str, Any]]] = {}
    for episode in episodes:
        by_normalized_name.setdefault(_normalize_episode_title(episode['name']), []).append(episode)
        number = _episode_number(episode.get('idx'))
        if number is not None:
            by_number.setdefault(number, []).append(episode)
    mapped: list[str] = []
    missing: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    for target in targets:
        matches = by_normalized_name.get(target['normalized'], [])
        if not matches and target.get('number') is not None:
            matches = by_number.get(target['number'], [])
        if not matches:
            missing.append({'title': target['title'], 'number': target.get('number')})
            continue
        if len(matches) > 1:
            ambiguous.append({
                'title': target['title'],
                'number': target.get('number'),
                'matches': [_episode_candidate(match) for match in matches],
            })
            continue
        mapped.append(matches[0]['episode_key'])
    if missing:
        return {
            'isError': True,
            'code': 'repair_episode_mapping_missing',
            'message': 'Parent episode titles could not be mapped to the selected alternate book episodes',
            'missing': missing,
            'candidates': [_episode_candidate(item) for item in episodes[:12]],
        }
    if ambiguous:
        return {
            'isError': True,
            'code': 'repair_episode_mapping_ambiguous',
            'message': 'Parent episode titles map to multiple alternate book episodes',
            'ambiguous': ambiguous,
        }
    if len(set(mapped)) != len(mapped):
        return {
            'isError': True,
            'code': 'duplicate_episode_keys',
            'message': 'Mapped parent episode titles must produce unique alternate episode keys',
        }
    return mapped


def _parent_episode_title_targets(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]] | dict[str, Any]:
    submit_summary = parent_snapshot.get('submit_summary')
    arguments = submit_summary.get('arguments') if isinstance(submit_summary, dict) else None
    selections = arguments.get('episode_selections') if isinstance(arguments, dict) else None
    titles: list[str] = []
    if isinstance(selections, list):
        for selection in selections:
            if not isinstance(selection, dict):
                continue
            for title in selection.get('episode_titles') or []:
                clean_title = str(title or '').strip()
                if clean_title:
                    titles.append(clean_title)
    if not titles:
        return {
            'isError': True,
            'code': 'missing_parent_episode_titles',
            'message': 'episode_keys are required because the parent task has no submit_summary episode_titles',
        }
    targets: list[dict[str, Any]] = []
    for title in titles:
        targets.append({
            'title': title,
            'normalized': _normalize_episode_title(title),
            'number': _episode_number(title),
        })
    return targets


def _normalize_episode_title(value: str) -> str:
    return re.sub(r'[\W_]+', '', str(value or ''), flags=re.UNICODE).casefold()


def _episode_number(value: Any) -> int | None:
    if isinstance(value, int):
        return value
    text = str(value or '').strip()
    if not text:
        return None
    match = re.search(r'(\d+)', text)
    return int(match.group(1)) if match else None


def _episode_candidate(episode: dict[str, Any]) -> dict[str, Any]:
    return {
        'episode_key': episode['episode_key'],
        'idx': episode['idx'],
        'name': episode['name'],
    }


def _split_group_size(value: Any) -> int | dict[str, Any]:
    if value is None:
        return _MAX_SPLIT_GROUP_SIZE
    try:
        group_size = int(value)
    except (TypeError, ValueError):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'max_group_size must be an integer'}
    if group_size < 1 or group_size > _MAX_SPLIT_GROUP_SIZE:
        return {
            'isError': True,
            'code': 'invalid_payload',
            'message': f'max_group_size must be between 1 and {_MAX_SPLIT_GROUP_SIZE}',
        }
    return group_size


def _explicit_split_groups(value: Any) -> list[dict[str, Any]] | dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, list):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'split_groups must be a list'}
    if not value:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'split_groups must not be empty'}
    groups: list[dict[str, Any]] = []
    total_keys = 0
    seen_keys: set[str] = set()
    for item in value:
        if not isinstance(item, dict):
            return {'isError': True, 'code': 'invalid_payload', 'message': 'split_groups items must be objects'}
        book_key = str(item.get('book_key') or '').strip()
        keys_result = _repair_episode_keys(item.get('episode_keys'))
        if isinstance(keys_result, dict) and keys_result.get('isError'):
            return keys_result
        if not book_key:
            return {'isError': True, 'code': 'invalid_payload', 'message': 'split_groups items must include book_key'}
        duplicate_keys = [key for key in keys_result if key in seen_keys]
        if duplicate_keys:
            return {
                'isError': True,
                'code': 'duplicate_episode_keys',
                'message': 'split_groups episode_keys must be unique across groups',
                'duplicates': duplicate_keys,
            }
        seen_keys.update(keys_result)
        total_keys += len(keys_result)
        groups.append({'book_key': book_key, 'episode_keys': keys_result})
    if total_keys > _MAX_REPAIR_EPISODES:
        return {
            'isError': True,
            'code': 'too_many_repair_episodes',
            'message': f'split_groups must include at most {_MAX_REPAIR_EPISODES} episode keys in total',
        }
    return groups


def _parent_split_groups(parent_snapshot: dict[str, Any], max_group_size: int) -> list[dict[str, Any]] | dict[str, Any]:
    selections = _parent_episode_selections(parent_snapshot)
    if isinstance(selections, dict) and selections.get('isError'):
        return selections
    groups: list[dict[str, Any]] = []
    total_keys = 0
    seen_keys: set[str] = set()
    for selection in selections:
        book_key = str(selection.get('book_key') or '').strip()
        keys_result = _repair_episode_keys(selection.get('episode_keys'))
        if isinstance(keys_result, dict) and keys_result.get('isError'):
            return {
                'isError': True,
                'code': 'invalid_parent_episode_selections',
                'message': 'Parent episode_selections must include exact non-empty episode_keys',
                'selection': selection,
            }
        if not book_key:
            return {
                'isError': True,
                'code': 'invalid_parent_episode_selections',
                'message': 'Parent episode_selections must include book_key',
                'selection': selection,
            }
        duplicate_keys = [key for key in keys_result if key in seen_keys]
        if duplicate_keys:
            return {
                'isError': True,
                'code': 'duplicate_episode_keys',
                'message': 'Parent episode_selections episode_keys must be unique across groups',
                'duplicates': duplicate_keys,
            }
        seen_keys.update(keys_result)
        total_keys += len(keys_result)
        if total_keys > _MAX_REPAIR_EPISODES:
            return {
                'isError': True,
                'code': 'too_many_repair_episodes',
                'message': f'parent episode_selections must include at most {_MAX_REPAIR_EPISODES} episode keys in total',
            }
        groups.extend(
            {'book_key': book_key, 'episode_keys': keys_result[index:index + max_group_size]}
            for index in range(0, len(keys_result), max_group_size)
        )
    return groups


def _parent_episode_selections(parent_snapshot: dict[str, Any]) -> list[dict[str, Any]] | dict[str, Any]:
    payloads = [parent_snapshot.get('payload')]
    dlq = parent_snapshot.get('dlq')
    if isinstance(dlq, dict):
        payloads.append(dlq.get('payload'))
    for payload in payloads:
        if not isinstance(payload, dict):
            continue
        selections = payload.get('episode_selections')
        if isinstance(selections, list) and selections:
            normalized = [selection for selection in selections if isinstance(selection, dict)]
            if normalized:
                return normalized
    return {
        'isError': True,
        'code': 'missing_parent_episode_selections',
        'message': 'episode_keys or split_groups are required because the parent task has no exact episode_selections',
    }
