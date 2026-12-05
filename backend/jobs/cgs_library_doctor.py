"""Local library doctor planning for CGS repair workflows."""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any


def plan_library_doctor(
    books: list[dict[str, Any]],
    *,
    max_missing_per_series: int = 20,
) -> dict[str, Any]:
    issues: list[dict[str, Any]] = []
    for row in books:
        if row.get('kind') != 'series':
            continue
        issue = _missing_integer_chapters(row, max_missing_per_series=max_missing_per_series)
        if issue is not None:
            issues.append(issue)
    return {
        'schema_version': 1,
        'status': 'issues_found' if issues else 'clean',
        'issue_count': len(issues),
        'issues': issues,
    }


def _missing_integer_chapters(
    row: dict[str, Any],
    *,
    max_missing_per_series: int,
) -> dict[str, Any] | None:
    episodes = row.get('episodes')
    if not isinstance(episodes, list):
        return None
    by_number: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for episode in episodes:
        if not isinstance(episode, dict):
            continue
        ep = str(episode.get('ep') or '').strip()
        number = _integer_episode_number(ep)
        if number is not None:
            by_number[number].append({'ep': ep, 'title': episode.get('title')})
    if len(by_number) < 2:
        return None
    ordered = sorted(by_number)
    missing = [number for number in range(ordered[0], ordered[-1] + 1) if number not in by_number]
    if not missing or len(missing) > max_missing_per_series:
        return None
    duplicates = [
        {'number': number, 'episodes': items}
        for number, items in sorted(by_number.items())
        if len(items) > 1
    ]
    return {
        'type': 'missing_chapters',
        'book': str(row.get('book') or ''),
        'title': row.get('title'),
        'episode_count': int(row.get('episode_count') or len(episodes)),
        'present_range': {'first': ordered[0], 'last': ordered[-1]},
        'missing_numbers': missing,
        'duplicate_numbers': duplicates,
        'confidence': 'high',
        'repair_action': 'map_missing_chapters_with_cgs',
        'message': f"本地库疑似缺少 {len(missing)} 个连续章节",
    }


def _integer_episode_number(value: str) -> int | None:
    match = re.search(r'\d+(?:\.\d+)?', value)
    if not match or '.' in match.group(0):
        return None
    return int(match.group(0))


def plan_library_doctor_episode_redrive(
    *,
    parent_task_id: str,
    parent_payload: dict[str, Any],
    session_id: str,
    book_key: str,
    episodes: Any,
    issue_index: Any = 0,
) -> dict[str, Any]:
    if parent_payload.get('source') != 'library_doctor':
        return {
            'isError': True,
            'code': 'not_library_doctor_task',
            'message': 'Parent task is not a library_doctor repair-plan task',
        }
    plan = parent_payload.get('plan')
    if not isinstance(plan, dict):
        return {'isError': True, 'code': 'invalid_parent_payload', 'message': 'Parent task has no library doctor plan'}
    issue_result = _library_doctor_issue(plan, issue_index)
    if isinstance(issue_result, dict) and issue_result.get('isError'):
        return issue_result
    if issue_result.get('type') != 'missing_chapters':
        return {
            'isError': True,
            'code': 'unsupported_library_doctor_issue',
            'message': 'Only missing_chapters library doctor issues can be planned for redrive',
            'issue': issue_result,
        }
    missing_numbers = issue_result.get('missing_numbers')
    if not isinstance(missing_numbers, list) or not missing_numbers:
        return {'isError': True, 'code': 'no_missing_chapters', 'message': 'Library doctor issue has no missing chapters'}
    episodes_result = _library_doctor_episodes(episodes)
    if isinstance(episodes_result, dict) and episodes_result.get('isError'):
        return episodes_result
    selected: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    missing: list[int] = []
    for raw_number in missing_numbers:
        try:
            number = int(raw_number)
        except (TypeError, ValueError):
            return {'isError': True, 'code': 'invalid_parent_payload', 'message': 'missing_numbers must be integers'}
        matches = [item for item in episodes_result if item['number'] == number]
        if len(matches) == 1:
            selected.append(matches[0])
        elif matches:
            ambiguous.append({'number': number, 'matches': matches})
        else:
            missing.append(number)
    if ambiguous or missing:
        return {
            'isError': True,
            'code': 'library_doctor_mapping_ambiguous' if ambiguous else 'library_doctor_mapping_missing',
            'message': 'Missing local chapters did not map to exactly one CGS episode each',
            'parent_task_id': parent_task_id,
            'book_key': book_key,
            'issue': issue_result,
            'missing_numbers': missing_numbers,
            'ambiguous': ambiguous,
            'missing': missing,
            'candidates': [
                {'episode_key': item['episode_key'], 'idx': item['idx'], 'name': item['name'], 'number': item['number']}
                for item in episodes_result[:12]
            ],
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
        'issue_index': int(issue_index or 0),
        'issue': issue_result,
        'missing_numbers': missing_numbers,
        'selected_episodes': selected,
        'episode_selections': episode_selections,
        'redrive_payload': redrive_payload,
        'reason': 'library_doctor_missing_chapters_mapped',
    }


def _library_doctor_issue(plan: dict[str, Any], issue_index: Any) -> dict[str, Any]:
    issues = plan.get('issues')
    if not isinstance(issues, list) or not issues:
        return {'isError': True, 'code': 'no_library_doctor_issues', 'message': 'Library doctor plan has no issues'}
    try:
        index = int(issue_index or 0)
    except (TypeError, ValueError):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'issue_index must be an integer'}
    if index < 0 or index >= len(issues):
        return {'isError': True, 'code': 'invalid_payload', 'message': 'issue_index is outside the plan issue range'}
    issue = issues[index]
    if not isinstance(issue, dict):
        return {'isError': True, 'code': 'invalid_parent_payload', 'message': 'Library doctor issue must be an object'}
    return issue


def _library_doctor_episodes(value: Any) -> list[dict[str, Any]] | dict[str, Any]:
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
        number = _integer_episode_number(str(item.get('idx') if item.get('idx') is not None else name))
        if number is None:
            number = _integer_episode_number(name)
        if number is None:
            continue
        episodes.append({
            'episode_key': episode_key,
            'idx': item.get('idx'),
            'name': name,
            'number': number,
            'position': position,
        })
    if not episodes:
        return {'isError': True, 'code': 'invalid_payload', 'message': 'episodes have no integer chapter numbers'}
    return episodes
